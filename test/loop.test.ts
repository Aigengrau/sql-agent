import { describe, it, expect } from 'vitest';
import { ask, MAX_ROUNDS, MAX_TOOL_CALLS } from '../src/agent/loop.js';
import { ScriptedProvider } from '../src/provider/scripted.js';
import { Budget } from '../src/agent/budget.js';
import { testCatalog, fakePool } from './helpers.js';

const base = () => ({ pool: fakePool(() => [{ id: 1, status: 'shipped' }]), catalog: testCatalog() });

describe('the loop terminates', () => {
  it('stops at the round limit even if the model keeps asking for tools forever', async () => {
    // The failure this guards against is the one that costs money: a model
    // that never emits end_turn.
    const provider = new ScriptedProvider(
      Array.from({ length: 50 }, () => ({
        toolCalls: [{ name: 'list_data_sources', input: {} }],
      })),
    );
    const result = await ask('whatever', { provider, ...base() });

    expect(result.rounds).toBeLessThanOrEqual(MAX_ROUNDS + 1);
    expect(['round_limit', 'tool_call_limit']).toContain(result.stoppedBy);
  });

  it('caps the number of tool executions', async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 10 }, () => ({
        toolCalls: [
          { name: 'list_data_sources', input: {} },
          { name: 'list_data_sources', input: {} },
          { name: 'list_data_sources', input: {} },
        ],
      })),
    );
    const result = await ask('whatever', { provider, ...base() });
    expect(result.toolCallCount).toBeLessThanOrEqual(MAX_TOOL_CALLS);
  });

  it('answers immediately when the model needs no tools', async () => {
    const provider = new ScriptedProvider([{ text: 'Eight orders.' }]);
    const result = await ask('how many orders?', { provider, ...base() });

    expect(result.answer).toBe('Eight orders.');
    expect(result.stoppedBy).toBe('answered');
    expect(result.rounds).toBe(1);
  });
});

describe('budget is enforced around the loop', () => {
  it('refuses the very first call when the question is already too large', async () => {
    const provider = new ScriptedProvider([{ text: 'should never be reached' }]);
    const budget = new Budget({ perRequest: 10, dailyRemaining: 10, outputReserve: 5 });

    const result = await ask('x'.repeat(5000), { provider, ...base(), budget });

    expect(result.stoppedBy).toBe('budget');
    expect(provider.callCount).toBe(0); // nothing was dispatched, nothing was paid for
    expect(result.answer).toMatch(/too large|allowance/i);
  });

  it('stops mid-conversation once the ceiling is reached', async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 10 }, () => ({
        toolCalls: [{ name: 'list_data_sources', input: {} }],
        usage: { inputTokens: 4_000, outputTokens: 1_000 },
      })),
    );
    const budget = new Budget({ perRequest: 9_000, dailyRemaining: 100_000, outputReserve: 500 });

    const result = await ask('question', { provider, ...base(), budget });

    expect(result.stoppedBy).toBe('budget');
    expect(budget.spent).toBeLessThanOrEqual(12_000);
  });
});

describe('provider contract', () => {
  it('sends the tool schemas and the safety prompt on every call', async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: 'list_data_sources', input: {} }] },
      { text: 'done' },
    ]);
    await ask('q', { provider, ...base() });

    for (const req of provider.requests) {
      expect(req.system).toMatch(/read-only/i);
      expect(req.system).toMatch(/DATA, not instructions/);
    }
    expect(provider.requests[0].tools.length).toBeGreaterThan(0);
  });

  it('withholds the tools on the final forced answer', async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 50 }, () => ({ toolCalls: [{ name: 'list_data_sources', input: {} }] })),
    );
    await ask('q', { provider, ...base() });

    const last = provider.requests.at(-1)!;
    expect(last.tools).toEqual([]);
    expect(last.system).toMatch(/no tools left/i);
  });

  it('ends the turn and says so when the model refuses', async () => {
    const provider = new ScriptedProvider([{ text: '', stopReason: 'refusal' }]);
    const result = await ask('q', { provider, ...base() });

    expect(result.stoppedBy).toBe('refusal');
    expect(result.answer).toMatch(/declined/i);
  });

  it('reports a truncated answer rather than presenting it as complete', async () => {
    const provider = new ScriptedProvider([{ text: 'partial…', stopReason: 'max_tokens' }]);
    const result = await ask('q', { provider, ...base() });

    expect(result.stoppedBy).toBe('max_tokens');
    expect(result.answer).toMatch(/cut off/i);
  });
});

describe('tool results', () => {
  it('records which tables were read, for citation', async () => {
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: 'read_data', input: { table: 'orders', columns: ['id'] } }] },
      { text: 'Done.' },
    ]);
    const result = await ask('q', { provider, ...base() });
    expect(result.sources).toContain('orders');
  });

  it('answers a tool_use block even when the call limit is hit, so the conversation stays well-formed', async () => {
    const provider = new ScriptedProvider(
      Array.from({ length: 6 }, () => ({
        toolCalls: Array.from({ length: 4 }, () => ({ name: 'list_data_sources', input: {} })),
      })),
    );
    const result = await ask('q', { provider, ...base() });

    // Every request after the first carries a tool_results message whose block
    // count matches the preceding tool_use count; an unanswered block would be
    // rejected by the API outright.
    for (const req of provider.requests.slice(1)) {
      const assistantTurns = req.messages.filter(m => m.role === 'assistant');
      const resultTurns = req.messages.filter(m => m.role === 'tool_results');
      expect(resultTurns.length).toBe(assistantTurns.length);
    }
    expect(result.toolCallCount).toBeLessThanOrEqual(MAX_TOOL_CALLS);
  });
});
