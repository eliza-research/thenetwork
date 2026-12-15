import { describe, expect, test } from "vitest";
import { withRetry } from "../src/photos.ts";

describe("plat-photo-retry-caps", () => {
  test("plat-photo-retry-caps", async () => {
    let calls = 0; const sleeps: number[] = [];
    const rater = { id: "r", rate: async () => { calls++; throw Object.assign(new Error("down"), { status: 503 }); } };
    const wrapped = withRetry(rater as never, { attempts: 99, baseMs: 1000000000, sleep: async ms => { sleeps.push(ms); } });
    await expect(wrapped.rate({} as never, [])).rejects.toThrow("down");
    expect(calls).toBe(5); expect(Math.max(...sleeps)).toBeLessThanOrEqual(30000);
  });
});
