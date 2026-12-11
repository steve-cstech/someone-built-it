import { describe, expect, it } from 'vitest';
import { ruleProblems } from '../benchmark/rule-ready.js';

const example = (title: string) => `### ${title}\n\nIdea: a sample idea. Candidate: Acme. Sentence: "Acme does it." Label: direct.\n`;
const ready = `# The rival rule\n\n## The rule\n\nText.\n\n## Worked examples\n\n${['A', 'B', 'C', 'D', 'E'].map(example).join('\n')}`;

describe('ruleProblems (release gate for the classify prompt)', () => {
  it('passes a finished rule with five worked examples', () => {
    expect(ruleProblems(ready)).toEqual([]);
  });

  it('flags a placeholder left in the file', () => {
    expect(ruleProblems(ready.replace('Idea: a sample idea.', 'TO FILL IN with a case.'))).toEqual(
      expect.arrayContaining([expect.stringContaining('TO FILL IN')]),
    );
  });

  it('flags a draft status line', () => {
    expect(ruleProblems(`Status: draft.\n\n${ready}`)).toEqual(expect.arrayContaining([expect.stringContaining('Status: draft')]));
  });

  it('flags working-note references that must not reach the model', () => {
    expect(ruleProblems(`${ready}\nPending Steve's confirmation.\n`)).toEqual(expect.arrayContaining([expect.stringContaining('Steve')]));
    expect(ruleProblems(`${ready}\nIn code (Task 15) this changes.\n`)).toEqual(expect.arrayContaining([expect.stringContaining('Task')]));
  });

  it('flags fewer than five worked examples', () => {
    const four = ready.replace(example('E'), '');
    expect(ruleProblems(four)).toEqual(expect.arrayContaining([expect.stringContaining('5')]));
  });

  it('does not count headings outside the worked examples section', () => {
    const text = `# The rival rule\n\n### One\n### Two\n### Three\n### Four\n### Five\n\n## Worked examples\n\n${example('A')}`;
    expect(ruleProblems(text)).toEqual(expect.arrayContaining([expect.stringContaining('5')]));
  });
});
