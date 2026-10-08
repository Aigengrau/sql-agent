/**
 * A scripted provider for the tests.
 *
 * It replays a fixed list of responses, so the loop can be exercised end to
 * end — rounds, budget accounting, tool dispatch, limit handling — with no API
 * key, no network and no dependence on a model behaving the same way twice.
 *
 * This is why `Provider` is an interface. Testing an agent loop against a live
 * model tests the model; testing it against a script tests the loop.
 */
import type { Provider, ProviderRequest, ProviderResponse, ToolCall } from './types.js';

export interface ScriptedTurn {
  text?: string;
  toolCalls?: Omit<ToolCall, 'id'>[];
  usage?: { inputTokens: number; outputTokens: number };
  stopReason?: ProviderResponse['stopReason'];
}

export class ScriptedProvider implements Provider {
  readonly name = 'scripted';
  /** Every request the loop made, so tests can assert on what was sent. */
  readonly requests: ProviderRequest[] = [];
  private index = 0;

  constructor(private script: ScriptedTurn[]) {}

  get callCount(): number {
    return this.index;
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    this.requests.push(request);
    const turn = this.script[this.index] ?? { text: '(script exhausted)' };
    this.index += 1;

    const toolCalls = (turn.toolCalls ?? []).map((c, i) => ({
      ...c, id: `call_${this.index}_${i}`,
    }));

    return {
      text: turn.text ?? '',
      toolCalls,
      usage: turn.usage ?? { inputTokens: 500, outputTokens: 120 },
      stopReason: turn.stopReason ?? (toolCalls.length ? 'tool_use' : 'end_turn'),
    };
  }
}
