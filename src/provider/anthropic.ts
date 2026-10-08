/**
 * Claude provider.
 *
 * Notes on the choices here, since a few differ from the obvious default:
 *
 * · `tool_choice` is left as `auto`. Forcing a tool is both rejected by this
 *   model family and wrong for the job — the agent should be free to answer
 *   from what it already read instead of being compelled to read again.
 *
 * · `max_tokens` is derived from the budget's remaining headroom rather than
 *   set to a large constant. Two ceilings that disagree is one ceiling plus a
 *   bug, so the provider's hard cap and the accounting cap are the same number.
 *
 * · `stop_reason: 'refusal'` is surfaced rather than swallowed. The loop ends
 *   the turn and reports it; treating a refusal as empty prose would hand the
 *   user a blank answer with no explanation.
 *
 * · `thinking` is not passed at all. On this model family, omitting it runs
 *   adaptive thinking, which is what we want — and it cannot be configured
 *   away (an explicit `disabled`, or the old `budget_tokens`, is rejected).
 *   Omitting is therefore both the correct request and the one that does not
 *   pin us to a particular SDK version's view of the field.
 */
import Anthropic from '@anthropic-ai/sdk';
import type {
  Provider, ProviderRequest, ProviderResponse, ConversationMessage,
} from './types.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';

function toApiMessages(messages: ConversationMessage[]): Anthropic.MessageParam[] {
  return messages.map((m): Anthropic.MessageParam => {
    if (m.role === 'user') return { role: 'user', content: m.content };
    if (m.role === 'assistant') return { role: 'assistant', content: m.content as Anthropic.ContentBlockParam[] };
    // Every tool result for a round goes back in ONE user message. Splitting
    // them across several messages teaches the model to stop making parallel
    // calls, which quietly costs a round on every multi-read question.
    return {
      role: 'user',
      content: m.content.map((r): Anthropic.ToolResultBlockParam => ({
        type: 'tool_result',
        tool_use_id: r.toolUseId,
        content: typeof r.result === 'string' ? r.result : JSON.stringify(r.result),
        is_error: r.isError,
      })),
    };
  });
}

/** Anything not listed — including `pause_turn`, which this agent's purely
 *  client-side tool surface cannot produce — falls through to 'other'. */
const STOP_REASONS: Record<string, ProviderResponse['stopReason']> = {
  end_turn: 'end_turn',
  tool_use: 'tool_use',
  max_tokens: 'max_tokens',
  refusal: 'refusal',
};

export class AnthropicProvider implements Provider {
  readonly name = 'anthropic';
  private readonly client: Anthropic;

  constructor(private readonly model = DEFAULT_MODEL, client?: Anthropic) {
    // Zero-arg construction resolves credentials from the environment or an
    // `ant auth login` profile; there is no key handling in this file.
    this.client = client ?? new Anthropic();
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: request.maxTokens,
      system: request.system,
      tools: request.tools as Anthropic.ToolUnion[],
      messages: toApiMessages(request.messages),
    });

    const toolCalls = response.content
      .filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      .map(b => ({ id: b.id, name: b.name, input: b.input }));

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim();

    const stopReason = STOP_REASONS[response.stop_reason ?? ''] ?? 'other';

    return {
      text,
      toolCalls,
      usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      stopReason,
      // The raw assistant blocks are echoed back verbatim on the next round.
      // Reconstructing them from `text` would drop the tool_use blocks and
      // break the tool_use/tool_result pairing.
      ...({ rawContent: response.content } as object),
    };
  }
}
