import type { Report } from '../types.js';
import { ReportSchema } from './schema.js';

/** The structured form of the report, checked against the schema on the way out. */
export function renderJson(r: Report): string {
  return `${JSON.stringify(ReportSchema.parse(r), null, 2)}\n`;
}
