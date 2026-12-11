import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSecrets } from '../redact.js';
import { urlHash } from '../sources/cache.js';
import type { OpenedPage, Query, SearchHit, SourceId } from '../types.js';

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Every form a key could take in text that reaches the trail: as is, percent-encoded, and JSON-escaped. */
function secretForms(secrets: string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret));
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...forms];
}

/** Makes any value JSON-safe: an Error becomes { name, message }, a bigint a string, a cycle "[Circular]". */
function plain(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== 'object') return undefined;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  const out = Array.isArray(value)
    ? value.map((v) => plain(v, seen) ?? null)
    : Object.fromEntries(
        Object.entries(value)
          .map(([k, v]) => [k, plain(v, seen)] as const)
          .filter(([, v]) => v !== undefined),
      );
  seen.delete(value);
  return out;
}

/**
 * Writes a run's trail folder: every query, every page opened, every decision.
 * Everything passes through secret redaction first (Review Focus 4): a key can reach the trail inside an SDK
 * error message or a page that reflects query parameters.
 */
export class TrailWriter {
  readonly dir: string;
  private readonly forms: string[];

  constructor(runsDir: string, runId: string, secrets: string[]) {
    if (!RUN_ID.test(runId)) throw new Error(`Invalid run id "${runId}": use letters, digits, dot, dash and underscore`);
    this.dir = join(runsDir, runId);
    this.forms = secretForms(secrets);
    mkdirSync(this.dir, { recursive: true });
  }

  private redact(text: string): string {
    return redactSecrets(text, this.forms);
  }

  /** Redacts every string value and every object key, then serialises. */
  private json(value: unknown): string {
    const walk = (v: unknown): unknown => {
      if (typeof v === 'string') return this.redact(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [this.redact(k), walk(x)]));
      return v;
    };
    return JSON.stringify(walk(plain(value)));
  }

  private append(file: string, value: unknown): void {
    appendFileSync(join(this.dir, file), `${this.json(value)}\n`);
  }

  query(q: Query): void {
    this.append('queries.jsonl', q);
  }

  /** One line per search call, so a query that found nothing is still on record; a call that failed carries its `error`. */
  hits(source: SourceId, query: string, hits: SearchHit[], error?: string): void {
    this.append('hits.jsonl', { source, query, hits, ...(error ? { error } : {}) });
  }

  page(p: OpenedPage): void {
    const pages = join(this.dir, 'pages');
    mkdirSync(pages, { recursive: true });
    writeFileSync(join(pages, `${urlHash(p.url)}.json`), this.json(p));
  }

  decision(step: string, subject: string, data: unknown): void {
    this.append('decisions.jsonl', { step, subject, data });
  }

  report(md: string, json: string): void {
    writeFileSync(join(this.dir, 'report.md'), this.redact(md));
    writeFileSync(join(this.dir, 'report.json'), this.redact(json));
  }
}
