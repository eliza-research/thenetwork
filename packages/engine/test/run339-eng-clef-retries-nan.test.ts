import { describe, expect, test } from "vitest";
import { WorkersAIClefRater } from "../src/packs/dating/clef.ts";

describe("eng-clef-retries-nan", () => {
  test("eng-clef-retries-nan", async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) });
    const rater = new WorkersAIClefRater({ token: "t", accountId: "a", retries: NaN, fetch: fetch as never });
    const ask = (rater as never as { askWithRetry: (i: { bytes: Uint8Array }) => Promise<unknown> }).askWithRetry.bind(rater);
    await expect(ask({ bytes: new Uint8Array([1]) })).resolves.toEqual({ answers: {} });
    const rater2 = new WorkersAIClefRater({ token: "t", accountId: "a", retries: 1, retryDelayMs: NaN, timeoutMs: NaN, fetch: fetch as never }); const ask2 = (rater2 as never as { askWithRetry: (i: { bytes: Uint8Array }) => Promise<unknown> }).askWithRetry.bind(rater2); await expect(ask2({ bytes: new Uint8Array([1]) })).resolves.toEqual({ answers: {} });
  });
});
