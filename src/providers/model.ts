import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { z } from 'zod';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export interface CompleteRequest<T> {
  system: string;
  user: string;
  schema: z.ZodType<T>;
  /** Names the call site, e.g. "classify". Used in errors and as a fixture key. */
  label: string;
  /** Returns an error message for a value that parses but breaks a code rule. Counts as a schema failure. */
  validate?: (value: T) => string | undefined;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }>;
}

/** Thrown after the one retry also fails the schema (or the validate rule). */
export class SchemaError extends Error {
  attempts: number;
  label: string;
  constructor(label: string, attempts: number, detail: string) {
    super(`Model reply for "${label}" failed the schema after ${attempts} attempts: ${detail}`);
    this.name = 'SchemaError';
    this.label = label;
    this.attempts = attempts;
  }
}

export function requestKey(label: string, system: string, user: string): string {
  const hash = createHash('sha256')
    .update(system + '\n' + user)
    .digest('hex')
    .slice(0, 16);
  return `${label}#${hash}`;
}

const MAX_ATTEMPTS = 2;

/**
 * Calls once, parses and validates the reply; on failure calls once more, then throws SchemaError.
 * `call` may return an already-parsed value or a JSON string (bad JSON counts as a schema failure).
 * Errors thrown by `call` itself (network, auth) are not schema failures and pass through.
 */
export async function withSchemaRetry<T>(
  call: () => Promise<unknown>,
  schema: z.ZodType<T>,
  label: string,
  validate?: (value: T) => string | undefined,
): Promise<T> {
  let lastProblem = 'unknown';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let raw = await call();
    if (typeof raw === 'string') {
      try {
        raw = JSON.parse(raw);
      } catch {
        lastProblem = 'reply was not valid JSON';
        continue;
      }
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      lastProblem = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
        .join('; ');
      continue;
    }
    const problem = validate?.(parsed.data);
    if (problem !== undefined) {
      lastProblem = problem;
      continue;
    }
    return parsed.data;
  }
  throw new SchemaError(label, MAX_ATTEMPTS, lastProblem);
}

/**
 * Test double. Canned replies are looked up by requestKey first, then by bare label, so
 * hand-written tests key by label and recorded fixtures key by request. Each key serves its
 * replies in order (an array so the retry can be exercised).
 */
export class FakeModelProvider implements ModelProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  private readonly next = new Map<string, number>();

  constructor(private readonly replies: Map<string, unknown[]>) {}

  async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
    const key = requestKey(req.label, req.system, req.user);
    const slot = this.replies.has(key) ? key : req.label;
    const queue = this.replies.get(slot);
    if (!queue) throw new Error(`FakeModelProvider: no canned reply for ${key} or "${req.label}"`);
    const value = await withSchemaRetry(
      async () => {
        const i = this.next.get(slot) ?? 0;
        if (i >= queue.length) throw new Error(`FakeModelProvider: no canned reply left for "${slot}"`);
        this.next.set(slot, i + 1);
        return queue[i];
      },
      req.schema,
      req.label,
      req.validate,
    );
    return { value, usage: { inputTokens: 0, outputTokens: 0, usd: 0 } };
  }
}

/**
 * Wraps a real provider and saves every reply it returns, under its `requestKey`, to a JSON file in the
 * shape `FakeModelProvider` reads (`{ [key]: reply[] }`), so a recorded run replays whatever order the
 * concurrent calls arrive in. Identical requests keep their replies in order. A call that fails records
 * nothing. The file is rewritten after every reply, so a run that stops half way keeps what it had.
 * Starts empty: a new recording never merges with an older file.
 */
export class RecordingModelProvider implements ModelProvider {
  readonly name: string;
  readonly model: string;
  private readonly recorded: Record<string, unknown[]> = {};

  constructor(
    private readonly inner: ModelProvider,
    private readonly file: string,
  ) {
    this.name = inner.name;
    this.model = inner.model;
  }

  async complete<T>(req: CompleteRequest<T>): Promise<{ value: T; usage: ModelUsage }> {
    const out = await this.inner.complete(req);
    const key = requestKey(req.label, req.system, req.user);
    (this.recorded[key] ??= []).push(out.value);
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.recorded, null, 2)}\n`);
    return out;
  }
}
