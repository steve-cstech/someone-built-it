import { readFileSync } from 'node:fs';
import { packagePath } from './paths.js';

export const VERSION: string = (
  JSON.parse(readFileSync(packagePath('package.json'), 'utf8')) as { version: string }
).version;

export { runPipeline } from './pipeline/run.js';
export type { RunOptions } from './pipeline/run.js';
export type { Report, RunResult } from './types.js';
