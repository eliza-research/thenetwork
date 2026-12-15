import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-photo-words-invisible", () => {
  test("mcp-photo-words-invisible", () => {
    const host = defaultApps().ntwrk;
    expect(checkArgs("photo_request", { words: "\u200b\u200b\u200b" }, ["ntwrk"], host).ok).toBe(false);
    const ok = checkArgs("photo_request", { words: "the blue one" }, ["ntwrk"], host);
    expect(ok.ok).toBe(true);
  });
});
