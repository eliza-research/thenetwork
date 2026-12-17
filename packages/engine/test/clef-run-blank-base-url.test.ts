import { describe, expect, test } from "vitest";
import { clefRun, type ClefFetch } from "../src/packs/dating/clef.ts";

const capture = () => {
  const urls: string[] = [];
  const fetch: ClefFetch = async (url) => {
    urls.push(url);
    return { ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) };
  };
  return { urls, fetch };
};

describe("clefRun baseUrl", () => {
  test("a blank baseUrl falls back to the Workers AI base, not a relative URL", async () => {
    for (const baseUrl of ["", "   "]) {
      const { urls, fetch } = capture();
      await clefRun({ token: "t", accountId: "acct", baseUrl, fetch }, { state: "s", questions: {} });
      expect(urls).toEqual(["https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef"]);
    }
  });

  test("a stated baseUrl is still used", async () => {
    const { urls, fetch } = capture();
    await clefRun({ token: "t", accountId: "acct", baseUrl: "http://127.0.0.1:9999", fetch }, { state: "s", questions: {} });
    expect(urls).toEqual(["http://127.0.0.1:9999/accounts/acct/ai/run/@cf/cloudflare/clef"]);
  });
});
