import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mapLimit } from '../src/limit.js';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('mapLimit', () => {
  it('runs at most `concurrency` calls at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 14 }, (_, i) => i);
    const promise = mapLimit(
      items,
      async (n) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await sleep(100);
        inFlight -= 1;
        return n;
      },
      { concurrency: 6 },
    );
    await vi.runAllTimersAsync();
    await promise;
    expect(peak).toBe(6);
  });

  it('keeps input order even when later items finish first', async () => {
    const promise = mapLimit([300, 100, 200], async (ms) => {
      await sleep(ms);
      return `done ${ms}`;
    }, { concurrency: 3 });
    await vi.runAllTimersAsync();
    expect(await promise).toEqual(['done 300', 'done 100', 'done 200']);
  });

  it('starts two items on the same host at least minHostGapMs apart', async () => {
    const starts = new Map<string, number[]>();
    const items = ['a.com/1', 'a.com/2', 'a.com/3', 'b.com/1'];
    const promise = mapLimit(
      items,
      async (item) => {
        const host = item.split('/')[0] as string;
        starts.set(host, [...(starts.get(host) ?? []), Date.now()]);
        await sleep(10);
        return item;
      },
      { concurrency: 6, hostOf: (item) => item.split('/')[0] as string, minHostGapMs: 1000 },
    );
    await vi.runAllTimersAsync();
    await promise;
    const a = starts.get('a.com') as number[];
    expect(a).toHaveLength(3);
    expect(a[1]! - a[0]!).toBeGreaterThanOrEqual(1000);
    expect(a[2]! - a[1]!).toBeGreaterThanOrEqual(1000);
  });

  it('does not make a different host wait behind a busy host', async () => {
    const first = Date.now();
    const startedAt: Record<string, number> = {};
    const items = ['a.com/1', 'a.com/2', 'a.com/3', 'b.com/1'];
    const promise = mapLimit(
      items,
      async (item) => {
        startedAt[item] = Date.now() - first;
        return item;
      },
      { concurrency: 2, hostOf: (item) => item.split('/')[0] as string, minHostGapMs: 1000 },
    );
    await vi.runAllTimersAsync();
    await promise;
    // b.com is not held up by the two later a.com items.
    expect(startedAt['b.com/1']).toBe(0);
    expect(startedAt['a.com/2']).toBe(1000);
    expect(startedAt['a.com/3']).toBe(2000);
  });

  it('applies no spacing without hostOf', async () => {
    const promise = mapLimit([1, 2, 3], async (n) => n * 2, { concurrency: 1, minHostGapMs: 1000 });
    await vi.runAllTimersAsync();
    expect(await promise).toEqual([2, 4, 6]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns an empty array for no items', async () => {
    expect(await mapLimit([], async () => 1, { concurrency: 6 })).toEqual([]);
  });

  it('rejects with the first error and starts nothing more', async () => {
    const ran: number[] = [];
    const promise = mapLimit(
      [1, 2, 3, 4],
      async (n) => {
        ran.push(n);
        if (n === 2) throw new Error('boom');
        return n;
      },
      { concurrency: 1 },
    );
    const settled = expect(promise).rejects.toThrow('boom');
    await vi.runAllTimersAsync();
    await settled;
    expect(ran).toEqual([1, 2]);
  });

  it('refuses a concurrency below 1', async () => {
    await expect(mapLimit([1], async (n) => n, { concurrency: 0 })).rejects.toThrow(/concurrency/);
  });
});
