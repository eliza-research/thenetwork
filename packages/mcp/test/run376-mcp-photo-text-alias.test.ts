import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-photo-text-alias", () => {
  test("mcp-photo-text-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"text": "the beach one"});
    const result = checkArgs("photo_request", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.words).toBe("the beach one");
    expect("text" in input).toBe(true);
    expect("words" in input).toBe(false);
    const both = checkArgs("photo_request", { "words": "the beach one", "text": "another one" }, ["slop"], host);
    expect(both.ok).toBe(true);
    if (both.ok) expect(both.words).toBe("the beach one");
    expect(checkArgs("get_updates", { "text": "the beach one" }, ["slop"], host).ok).toBe(false);
  });
});
