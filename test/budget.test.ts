import { describe, it, expect } from 'vitest';
import { Budget, BudgetExceededError, estimateTokens, estimateRequest } from '../src/agent/budget.js';

describe('estimateTokens', () => {
  it('counts denser for CJK and Cyrillic than for Latin', () => {
    const latin = estimateTokens('a'.repeat(300));
    const cyrillic = estimateTokens('я'.repeat(300));
    const cjk = estimateTokens('日'.repeat(300));
    expect(cyrillic).toBeGreaterThan(latin);
    expect(cjk).toBeGreaterThan(cyrillic);
  });

  it('handles a mixed-script string without applying one wrong divisor to all of it', () => {
    const mixed = 'total: 合計 итого';
    expect(estimateTokens(mixed)).toBeGreaterThan(0);
    expect(estimateTokens(mixed)).toBeLessThan(mixed.length);
  });

  it('is zero for empty input', () => {
    expect(estimateTokens('')).toBe(0);
  });
});

describe('estimateRequest', () => {
  it('counts the tool schemas, which are billed but invisible in the message list', () => {
    const withoutTools = estimateRequest({ system: 'sys', messages: [{ content: 'hi' }] });
    const withTools = estimateRequest({
      system: 'sys',
      messages: [{ content: 'hi' }],
      toolSchemas: [{ name: 'read_data', description: 'x'.repeat(2000) }],
    });
    expect(withTools).toBeGreaterThan(withoutTools + 400);
  });
});

describe('Budget.admit', () => {
  it('refuses before the call when the question alone would breach the per-request cap', () => {
    const budget = new Budget({ perRequest: 1_000, dailyRemaining: 100_000, outputReserve: 200 });
    expect(() => budget.admit(5_000)).toThrow(BudgetExceededError);
    // Nothing was spent — the refusal happened before dispatch, which is the
    // entire point of the module.
    expect(budget.spent).toBe(0);
  });

  it('tells the user how to make the question answerable', () => {
    const budget = new Budget({ perRequest: 1_000, dailyRemaining: 100_000, outputReserve: 200 });
    expect(() => budget.admit(5_000)).toThrow(/Narrow it/);
  });

  it('distinguishes a daily breach from a per-request breach', () => {
    const budget = new Budget({ perRequest: 50_000, dailyRemaining: 300, outputReserve: 100 });
    try {
      budget.admit(1_000);
      expect.unreachable();
    } catch (err) {
      expect((err as BudgetExceededError).scope).toBe('daily');
    }
  });

  it('reserves room for the answer, so reads cannot consume the whole allowance', () => {
    const budget = new Budget({ perRequest: 1_000, dailyRemaining: 100_000, outputReserve: 400 });
    expect(() => budget.admit(700)).toThrow(BudgetExceededError); // 700 + 400 > 1000
    expect(() => budget.admit(500)).not.toThrow();                // 500 + 400 <= 1000
  });
});

describe('Budget.record', () => {
  it('accumulates reported usage', () => {
    const budget = new Budget();
    budget.record({ inputTokens: 1_000, outputTokens: 200 }, 900);
    expect(budget.spent).toBe(1_200);
    expect(budget.usage.reported).toBe(true);
    expect(budget.usage.requests).toBe(1);
  });

  it('charges the estimate when the provider reports nothing, never zero', () => {
    const budget = new Budget({ perRequest: 20_000, dailyRemaining: 100_000, outputReserve: 500 });
    budget.record(undefined, 3_000);
    // A zero here would make an unreported call free and the ceiling advisory.
    expect(budget.spent).toBe(3_500);
    expect(budget.usage.reported).toBe(false);
  });

  it('shrinks the remaining headroom as it spends', () => {
    const budget = new Budget({ perRequest: 10_000, dailyRemaining: 100_000, outputReserve: 0 });
    expect(budget.remaining()).toBe(10_000);
    budget.record({ inputTokens: 4_000, outputTokens: 1_000 }, 4_000);
    expect(budget.remaining()).toBe(5_000);
  });

  it('never reports negative headroom', () => {
    const budget = new Budget({ perRequest: 1_000, dailyRemaining: 1_000, outputReserve: 0 });
    budget.record({ inputTokens: 5_000, outputTokens: 0 }, 5_000);
    expect(budget.remaining()).toBe(0);
  });
});
