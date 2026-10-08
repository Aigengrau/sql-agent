/**
 * The bounded agent loop.
 *
 * An unbounded `while (stop_reason === 'tool_use')` loop is an unbounded
 * invoice. Everything below exists to make the worst case a known, small
 * number rather than whatever the model decides to do:
 *
 *   MAX_ROUNDS      paid calls per question, hard stop
 *   MAX_TOOL_CALLS  tool executions per question, hard stop
 *   Budget.admit    refuses the next call if it would breach the ceiling,
 *                   checked BEFORE dispatch, every round
 *
 * When a limit is hit the turn ends with whatever was gathered and says so.
 * Returning a partial, labelled answer beats both a silent truncation and an
 * exception the caller has to interpret.
 */
import { Budget, BudgetExceededError, estimateRequest } from './budget.js';
import { systemPrompt } from './prompt.js';
import { executeTool, type ToolContext } from '../tools/execute.js';
import { ALL_TOOLS, DATA_TOOLS } from '../tools/definitions.js';
import type { Provider, ConversationMessage } from '../provider/types.js';
import type { CsvFile } from '../export/csv.js';
import type { Catalog } from '../catalog.js';
import type { Pool } from 'pg';

/** Three reads and a reply is enough for every question this tool surface can
 *  answer. A fourth round has, in practice, always meant the model was lost. */
export const MAX_ROUNDS = 4;
export const MAX_TOOL_CALLS = 6;
export const MAX_FILES = 2;

export interface AgentResult {
  answer: string;
  files: CsvFile[];
  sources: string[];
  rounds: number;
  toolCallCount: number;
  usage: Budget['usage'];
  /** Why the turn ended — useful in logs and asserted in the tests. */
  stoppedBy: 'answered' | 'round_limit' | 'tool_call_limit' | 'budget' | 'refusal' | 'max_tokens';
}

export interface AskOptions {
  provider: Provider;
  pool: Pool;
  catalog: Catalog;
  budget?: Budget;
  allowFiles?: boolean;
}

export async function ask(question: string, opts: AskOptions): Promise<AgentResult> {
  const budget = opts.budget ?? new Budget();
  const allowFiles = opts.allowFiles ?? true;
  const tools = allowFiles ? ALL_TOOLS : DATA_TOOLS;
  const system = systemPrompt({ fileTools: allowFiles });

  const ctx: ToolContext = {
    pool: opts.pool,
    catalog: opts.catalog,
    sources: new Set(),
    files: [],
    maxFiles: MAX_FILES,
  };

  const messages: ConversationMessage[] = [{ role: 'user', content: question }];

  let answer = '';
  let toolCallCount = 0;
  let round = 0;
  let stoppedBy: AgentResult['stoppedBy'] = 'round_limit';

  const finish = (reason: AgentResult['stoppedBy'], note?: string): AgentResult => ({
    answer: note ? [answer, note].filter(Boolean).join('\n\n') : answer,
    files: ctx.files,
    sources: [...ctx.sources],
    rounds: round,
    toolCallCount,
    usage: budget.usage,
    stoppedBy: reason,
  });

  while (round < MAX_ROUNDS) {
    const estimated = estimateRequest({ system, messages, toolSchemas: tools });

    // Before the paid call, every time. The first round can be refused too —
    // a question with a huge pasted payload should never reach the provider.
    try {
      budget.admit(estimated);
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        return finish('budget', round === 0 ? err.message : `Stopping here: ${err.message}`);
      }
      throw err;
    }

    // Keep the provider's own cap and the accounting cap identical.
    const maxTokens = Math.max(512, Math.min(8192, budget.remaining()));

    round += 1;
    const response = await opts.provider.complete({ system, messages, tools, maxTokens });
    budget.record(response.usage, estimated);

    if (response.text) answer = response.text;

    if (response.stopReason === 'refusal') {
      return finish('refusal', 'The model declined to answer this request.');
    }
    if (response.stopReason === 'max_tokens') {
      return finish('max_tokens', 'The answer was cut off at the output limit.');
    }
    if (!response.toolCalls.length) {
      return finish('answered');
    }

    // Echo the assistant turn back verbatim. `rawContent` is the provider's
    // own blocks; the fallback keeps the replay provider (which has no raw
    // blocks) producing a well-formed pairing.
    const raw = (response as { rawContent?: unknown }).rawContent;
    messages.push({
      role: 'assistant',
      content: raw ?? [
        ...(response.text ? [{ type: 'text', text: response.text }] : []),
        ...response.toolCalls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
      ],
    });

    const results: { toolUseId: string; result: unknown; isError: boolean }[] = [];
    let hitCallLimit = false;

    for (const call of response.toolCalls) {
      if (toolCallCount >= MAX_TOOL_CALLS) {
        // Still answer the block — an unanswered tool_use is a malformed
        // conversation, and the next request would be rejected outright.
        results.push({
          toolUseId: call.id,
          result: { error: `Tool-call limit of ${MAX_TOOL_CALLS} reached. Answer from what you already have.` },
          isError: true,
        });
        hitCallLimit = true;
        continue;
      }
      toolCallCount += 1;
      const outcome = await executeTool(call.name, call.input, ctx);
      results.push({ toolUseId: call.id, result: outcome.result, isError: outcome.isError });
    }

    messages.push({ role: 'tool_results', content: results });

    if (hitCallLimit && round >= MAX_ROUNDS - 1) {
      stoppedBy = 'tool_call_limit';
      break;
    }
  }

  // Out of rounds. One last call with the tools withheld, so the model has to
  // answer from what it gathered instead of asking for more — but only if the
  // budget still allows it.
  const estimated = estimateRequest({ system, messages });
  try {
    budget.admit(estimated);
  } catch {
    return finish(stoppedBy === 'tool_call_limit' ? 'tool_call_limit' : 'round_limit',
      'Stopped at the limit for this question; the answer above may be incomplete.');
  }

  const final = await opts.provider.complete({
    system: `${system}\n\nYou have no tools left for this question. Answer from the data already gathered, and say plainly if it is incomplete.`,
    messages,
    tools: [],
    maxTokens: Math.max(512, Math.min(4096, budget.remaining())),
  });
  budget.record(final.usage, estimated);
  if (final.text) answer = final.text;

  return finish(stoppedBy === 'tool_call_limit' ? 'tool_call_limit' : 'round_limit');
}
