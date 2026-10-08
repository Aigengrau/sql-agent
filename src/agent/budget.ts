/**
 * Token ceilings, enforced before the paid call.
 *
 * THE POINT, because it is easy to miss: provider `usage` arrives *with the
 * response*. By the time you can read what a call cost, you have already
 * bought it. A budget that only reads `usage` is not a budget — it is a
 * receipt. So this module estimates the input before dispatching and refuses
 * over-budget questions up front, then reconciles against reported `usage`
 * between rounds, where real numbers are available and still actionable.
 *
 * The estimate is deliberately pessimistic. Letting an expensive question
 * through is a worse failure than asking a user to narrow a cheap one, so when
 * the estimator is unsure it rounds against the user.
 *
 * CALIBRATION. chars/token is language-dependent and the difference is not
 * small: English prose runs about 4 chars/token, while Cyrillic and Japanese
 * run far denser in tokens per character because they fragment into more
 * subword pieces. The divisors below are per-script and chosen to under-
 * estimate the divisor (and so over-estimate tokens) across a sample of real
 * payloads. If you fork this, re-measure with the provider's token-counting
 * endpoint and put your own numbers here — do not trust these for your mix.
 */

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** false when the provider reported nothing — then the estimate is charged
   *  instead of zero, so an unreported call still consumes the daily budget. */
  reported: boolean;
  requests: number;
}

export interface BudgetLimits {
  /** Ceiling for a single question: input + output across every round. */
  perRequest: number;
  /** What this caller has left today. */
  dailyRemaining: number;
  /** Reserve for the final answer, so a question cannot spend its whole
   *  allowance on tool reads and then have nothing left to reply with. */
  outputReserve: number;
}

export const DEFAULT_LIMITS: BudgetLimits = {
  perRequest: 20_000,
  dailyRemaining: 100_000,
  outputReserve: 2_000,
};

export class BudgetExceededError extends Error {
  constructor(message: string, readonly scope: 'request' | 'daily') {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** Per-script divisors. Lower divisor ⇒ more estimated tokens ⇒ safer. */
const DIVISOR = {
  cjk: 1.6,      // Japanese / Chinese / Korean
  cyrillic: 3.1, // measured against real payloads; 0–23% over, never under
  latin: 3.6,    // conservative against the ~4.0 that English prose averages
};

/**
 * Estimates tokens for a string without calling out to a tokeniser.
 *
 * A single divisor over a mixed-script string is wrong in both directions at
 * once, so each script is counted and divided separately.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0, cyrillic = 0, other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xf900 && cp <= 0xfaff)) cjk++;
    else if ((cp >= 0x0400 && cp <= 0x04ff) || (cp >= 0x0500 && cp <= 0x052f)) cyrillic++;
    else other++;
  }
  return Math.ceil(cjk / DIVISOR.cjk + cyrillic / DIVISOR.cyrillic + other / DIVISOR.latin);
}

/** Estimates a whole request: system prompt, every message, and tool schemas. */
export function estimateRequest(parts: {
  system?: string;
  messages: { content: unknown }[];
  toolSchemas?: unknown;
}): number {
  let total = estimateTokens(parts.system ?? '');
  for (const m of parts.messages) {
    total += typeof m.content === 'string'
      ? estimateTokens(m.content)
      : estimateTokens(JSON.stringify(m.content));
  }
  // Tool schemas are billed as input even though they are invisible in the
  // message list. Counting them is the difference between a budget that holds
  // and one that is quietly 2,000 tokens optimistic on every call.
  if (parts.toolSchemas) total += estimateTokens(JSON.stringify(parts.toolSchemas));
  // Per-message framing overhead the provider adds on top of the content.
  return total + 8 * parts.messages.length;
}

export class Budget {
  readonly usage: Usage = { inputTokens: 0, outputTokens: 0, reported: true, requests: 0 };

  constructor(private limits: BudgetLimits = DEFAULT_LIMITS) {}

  get spent(): number {
    return this.usage.inputTokens + this.usage.outputTokens;
  }

  /**
   * Call immediately before dispatching. Throws rather than returning a
   * boolean: a budget check whose result can be ignored by a missing `if` is
   * not a control.
   */
  admit(estimatedInput: number): void {
    const projected = this.spent + estimatedInput + this.limits.outputReserve;

    if (projected > this.limits.perRequest) {
      throw new BudgetExceededError(
        `This question is too large to answer within the per-question budget of ` +
        `${this.limits.perRequest.toLocaleString()} tokens (needs about ` +
        `${projected.toLocaleString()}). Narrow it — fewer columns, a date range, ` +
        `or one entity at a time.`,
        'request',
      );
    }
    if (projected > this.limits.dailyRemaining) {
      throw new BudgetExceededError(
        `Not enough of today's allowance left: ${this.limits.dailyRemaining.toLocaleString()} ` +
        `tokens remain and this needs about ${projected.toLocaleString()}.`,
        'daily',
      );
    }
  }

  /**
   * Call after every response. `undefined` means the provider told us nothing,
   * in which case the estimate is charged — billing a zero would turn an
   * unreported call into a free one and the ceiling into a suggestion.
   */
  record(reported: { inputTokens: number; outputTokens: number } | undefined, estimatedInput: number): void {
    this.usage.requests += 1;
    if (reported) {
      this.usage.inputTokens += reported.inputTokens;
      this.usage.outputTokens += reported.outputTokens;
    } else {
      this.usage.reported = false;
      this.usage.inputTokens += estimatedInput;
      this.usage.outputTokens += this.limits.outputReserve;
    }
  }

  /** Headroom for the next round, so the loop can stop before overspending. */
  remaining(): number {
    return Math.max(0, Math.min(
      this.limits.perRequest - this.spent,
      this.limits.dailyRemaining - this.spent,
    ));
  }
}
