/**
 * The provider seam.
 *
 * Why this exists at all: the tests must run in CI with no API key and no
 * network. A recorded-transcript provider satisfies the same interface, so the
 * agent loop — the part with the actual logic in it — is testable end to end
 * without spending money or depending on a model being deterministic.
 *
 * It is a narrow interface on purpose. It carries what this agent needs and
 * nothing else; it is not an attempt at a general abstraction over providers.
 */

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface ProviderResponse {
  /** Assistant prose, if any. */
  text: string;
  toolCalls: ToolCall[];
  /** `undefined` when the provider reported nothing — the budget charges the
   *  estimate in that case rather than zero. */
  usage?: { inputTokens: number; outputTokens: number };
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';
}

export interface ProviderRequest {
  system: string;
  messages: ConversationMessage[];
  tools: unknown[];
  maxTokens: number;
}

export type ConversationMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: unknown }
  | { role: 'tool_results'; content: { toolUseId: string; result: unknown; isError: boolean }[] };

export interface Provider {
  readonly name: string;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}
