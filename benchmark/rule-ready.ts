import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { packagePath } from '../src/paths.js';

export const MIN_EXAMPLES = 5;

/**
 * Release gate for `docs/rival-rule.md`, which is the classify system prompt. Returns the problems
 * that would put working notes or an unfinished file in front of the model (empty means ready).
 * Run it before any classify benchmark and at release: `npm run check:rule`.
 */
export function ruleProblems(text: string): string[] {
  const problems: string[] = [];
  if (/TO FILL IN/.test(text)) problems.push('contains a "TO FILL IN" placeholder');
  if (/Status:\s*draft/i.test(text)) problems.push('contains a "Status: draft" line');
  if (/\bSteve\b/.test(text)) problems.push('mentions Steve (working note, not prompt text)');
  if (/\bTasks?\s+\d/.test(text)) problems.push('mentions a plan Task (working note, not prompt text)');
  const section = text.split(/^## Worked examples\s*$/m)[1]?.split(/^## /m)[0] ?? '';
  const examples = (section.match(/^### /gm) ?? []).length;
  if (examples < MIN_EXAMPLES) problems.push(`has ${examples} worked examples, needs at least ${MIN_EXAMPLES}`);
  return problems;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const problems = ruleProblems(readFileSync(packagePath('docs/rival-rule.md'), 'utf8'));
  if (problems.length > 0) {
    console.error(`docs/rival-rule.md is not ready to be the classify prompt:\n- ${problems.join('\n- ')}`);
    process.exit(1);
  }
  console.log('docs/rival-rule.md is ready.');
}
