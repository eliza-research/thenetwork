import { describe, expect, test } from "vitest";
import { clefRun, WorkersAIClefRater } from "../src/packs/dating/clef.ts";

describe("eng-clef-blank-credentials", () => {
  test("eng-clef-blank-credentials", async () => {
    let calls = 0;
    const fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) }; };
    await expect(clefRun({ token: "   ", accountId: "a", fetch: fetch as never }, { state: "s", questions: {} })).rejects.toThrow();
    await expect(clefRun({ token: "t", accountId: "  ", fetch: fetch as never }, { state: "s", questions: {} })).rejects.toThrow();
    expect(calls).toBe(0);
    expect(() => new WorkersAIClefRater({ token: " ", accountId: "a" })).toThrow();
  });
});
