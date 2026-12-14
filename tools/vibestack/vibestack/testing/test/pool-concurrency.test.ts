import { expect, test } from "vitest";
import { pool } from "../../util.ts";

test("pool still runs every item when concurrency is NaN", async () => {
  const seen: number[] = [];
  const out = await pool([1, 2, 3], async (n) => { seen.push(n); return n * 2; }, Number.NaN);
  expect(out).toEqual([2, 4, 6]);
  expect(seen).toEqual([1, 2, 3]);
});

test("pool keeps its lane cap for a finite concurrency", async () => {
  let running = 0, peak = 0;
  const out = await pool([1, 2, 3, 4], async (n) => {
    running++; peak = Math.max(peak, running);
    await Promise.resolve();
    running--;
    return n;
  }, 2);
  expect(out).toEqual([1, 2, 3, 4]);
  expect(peak).toBeLessThanOrEqual(2);
});
