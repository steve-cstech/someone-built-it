import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { normaliseUrl } from '../match.js';
import type { OpenedPage } from '../types.js';

export const DAY_MS = 24 * 3600 * 1000;

const pageSchema = z.object({
  url: z.string(),
  finalUrl: z.string(),
  status: z.number(),
  title: z.string(),
  text: z.string(),
  links: z.array(z.string()),
  fetchedAt: z.string(),
  fromCache: z.boolean(),
  empty: z.boolean(),
  thin: z.boolean().optional(),
});

/** sha256 of the normalised address; the page cache and the trail both name files this way. */
export function urlHash(url: string): string {
  return createHash('sha256').update(normaliseUrl(url)).digest('hex');
}

/**
 * Pages on disk, one JSON file per address, keyed by the normalised address.
 * A file's age is its modification time. A missing, expired, unreadable or malformed file is a miss.
 */
export class PageCache {
  constructor(
    private readonly dir: string,
    private readonly ttlMs: number = DAY_MS,
  ) {}

  private file(url: string): string {
    return join(this.dir, `${urlHash(url)}.json`);
  }

  get(url: string): OpenedPage | undefined {
    const file = this.file(url);
    try {
      if (Date.now() - statSync(file).mtimeMs > this.ttlMs) return undefined;
      const parsed = pageSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      return parsed.success ? { ...parsed.data, fromCache: true } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Writes through a temporary file, so a reader never sees half a page. */
  put(page: OpenedPage): void {
    mkdirSync(this.dir, { recursive: true });
    const file = this.file(page.url);
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(page));
    renameSync(tmp, file);
  }
}
