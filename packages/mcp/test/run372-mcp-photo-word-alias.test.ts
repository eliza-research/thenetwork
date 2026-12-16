import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-photo-word-alias", () => {
  test("mcp-photo-word-alias", () => {
    const host = defaultApps().slop;
    const result = checkArgs("photo_request", { word: "the beach one" }, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.words).toBe("the beach one");
    const args = Object.freeze({ word: "the beach one" });
    const frozen = checkArgs("photo_request", args, ["slop"], host);
    expect(frozen.ok).toBe(true);
    expect(args.word).toBe("the beach one");
    expect("words" in args).toBe(false);
  });
});
