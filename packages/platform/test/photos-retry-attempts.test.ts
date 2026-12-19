import { describe, expect, test } from "vitest";
import { withRetry } from "../src/photos.ts";

function failingRater() {
  let calls = 0;
  const rater = {
    id: "test-rater",
    async rate() {
      calls++;
      throw Object.assign(new Error("upstream unavailable"), { status: 503 });
    },
  };
  return { rater, calls: () => calls };
}

describe("withRetry attempt bounds", () => {
  test("NaN attempts tries once instead of forever", async () => {
    const { rater, calls } = failingRater();
    const wrapped = withRetry(rater as never, { attempts: NaN, sleep: async () => {} });
    await expect(wrapped.rate({} as never, [])).rejects.toThrow("upstream unavailable");
    expect(calls()).toBe(1);
  });
  test("infinite attempts tries once instead of forever", async () => {
    const { rater, calls } = failingRater();
    const wrapped = withRetry(rater as never, { attempts: Infinity, sleep: async () => {} });
    await expect(wrapped.rate({} as never, [])).rejects.toThrow("upstream unavailable");
    expect(calls()).toBe(1);
  });
  test("fractional attempts floor, and a NaN base delay sleeps a finite time", async () => {
    const { rater, calls } = failingRater();
    const sleeps: number[] = [];
    const wrapped = withRetry(rater as never, {
      attempts: 2.9, baseMs: NaN, sleep: async (ms) => { sleeps.push(ms); },
    });
    await expect(wrapped.rate({} as never, [])).rejects.toThrow("upstream unavailable");
    expect(calls()).toBe(2);
    expect(sleeps).toHaveLength(1);
    expect(Number.isFinite(sleeps[0])).toBe(true);
  });
});
