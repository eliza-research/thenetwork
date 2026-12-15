import { describe, expect, test } from "vitest";
import { clefRun } from "../src/packs/dating/clef.ts";

describe("eng-clef-unknown-model", () => {
  test("eng-clef-unknown-model", async () => {
    let url = "";
    const fetch = async (u: string) => { url = u; return { ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) }; };
    await expect(clefRun({ token: "t", accountId: "a", model: "nope" as never, fetch: fetch as never }, { state: "s", questions: {} })).rejects.toThrow();
    expect(url).toBe("");
    await clefRun({ token: "t", accountId: "a", model: "clef-flash", fetch: fetch as never }, { state: "s", questions: {} });
    expect(url).toContain("@cf/cloudflare/clef-flash");
  });
});
