import { describe, expect, it } from "vitest";
import { smoke } from "./smoke.ts";

async function contentTypeChecks(homeType: string, skillType: string): Promise<{ home: boolean; skill: boolean }> {
  const fetchFn: typeof fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": homeType } });
    }
    if (url.pathname === "/SKILL.md") {
      return new Response("name: ntwrk-party\n", { status: 200, headers: { "content-type": skillType } });
    }
    return new Response("missing", { status: 404 });
  };
  const checks = await smoke("https://example.invalid", "ntwrk", { fetchFn });
  return {
    home: checks.find((check) => check.name === "GET / is 200 HTML")?.ok ?? false,
    skill: checks.find((check) => check.name === "GET /SKILL.md is 200 markdown")?.ok ?? false,
  };
}

describe("deploy smoke content types", () => {
  it("accepts the media type in any casing, with parameters", async () => {
    await expect(contentTypeChecks("text/html", "text/markdown")).resolves.toEqual({ home: true, skill: true });
    await expect(contentTypeChecks("Text/HTML; charset=utf-8", "Text/Plain; charset=utf-8"))
      .resolves.toEqual({ home: true, skill: true });
  });

  it("rejects a lookalike type that merely contains the expected name", async () => {
    await expect(contentTypeChecks("text/htmlx", "text/markdownx")).resolves.toEqual({ home: false, skill: false });
    await expect(contentTypeChecks("application/text/html", "application/xmarkdown"))
      .resolves.toEqual({ home: false, skill: false });
    await expect(contentTypeChecks("text/html-malicious", "text/plainx")).resolves.toEqual({ home: false, skill: false });
  });
});
