import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-photo-prompt-words", () => {
  test("mcp-photo-prompt-words", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"prompt": "the beach one"});
    const result = checkArgs("photo_request", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.words).toBe("the beach one");
    expect("prompt" in input).toBe(true);
    expect("words" in input).toBe(false);
    expect(checkArgs("my_photos", {"prompt": "the beach one"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("photo_request", {"prompt": "bogus_alias_value", "words": "the beach one"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.words).toBe("the beach one");
  });
});
