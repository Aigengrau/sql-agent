#!/usr/bin/env node
/**
 * CLI: ask the database a question.
 *
 *   npm run ask -- "which customers ordered most in 2026, by currency?"
 *   npm run ask -- --budget 8000 "total units shipped per category"
 */
import { writeFile } from 'node:fs/promises';
import { createPool } from './db.js';
import { Catalog } from './catalog.js';
import { AnthropicProvider } from './provider/anthropic.js';
import { Budget, DEFAULT_LIMITS } from './agent/budget.js';
import { ask } from './agent/loop.js';

function parseArgs(argv: string[]) {
  const out: { question: string[]; budget?: number; db?: string; noFiles: boolean } =
    { question: [], noFiles: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--budget') out.budget = Number(argv[++i]);
    else if (a === '--db') out.db = argv[++i];
    else if (a === '--no-files') out.noFiles = true;
    else out.question.push(a);
  }
  return { ...out, question: out.question.join(' ').trim() };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.question) {
    console.error('Usage: npm run ask -- [--budget N] [--db URL] [--no-files] "your question"');
    process.exit(2);
  }

  const pool = createPool({ connectionString: args.db });
  try {
    const catalog = await Catalog.load(pool);
    const budget = new Budget({
      ...DEFAULT_LIMITS,
      ...(args.budget ? { perRequest: args.budget } : {}),
    });

    const result = await ask(args.question, {
      provider: new AnthropicProvider(),
      pool,
      catalog,
      budget,
      allowFiles: !args.noFiles,
    });

    console.log('\n' + (result.answer || '(no answer)') + '\n');

    for (const file of result.files) {
      await writeFile(file.name, file.content, 'utf8');
      console.log(`→ wrote ${file.name} (${file.rowCount} rows${file.partial ? ', PARTIAL' : ''})`);
    }

    // Always print the cost. A cost control nobody looks at stops being one.
    const { usage } = result;
    console.error(
      `[${result.stoppedBy}] rounds=${result.rounds} tools=${result.toolCallCount} ` +
      `tokens=${usage.inputTokens + usage.outputTokens} ` +
      `(in ${usage.inputTokens} / out ${usage.outputTokens})` +
      `${usage.reported ? '' : ' ESTIMATED — provider reported no usage'}` +
      `${result.sources.length ? ` sources=${result.sources.join(',')}` : ''}`,
    );
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
