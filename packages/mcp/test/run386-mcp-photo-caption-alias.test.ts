import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-photo-caption-alias", () => {
  test("mcp-photo-caption-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"caption": "the beach one"});
    const result = checkArgs("photo_request", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.words).toBe("the beach one");
    expect("caption" in input).toBe(true);
    expect("words" in input).toBe(false);
    expect(checkArgs("my_photos", {"caption": "the beach one"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("photo_request", {"caption": "bogus_alias_value", "words": "the beach one"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.words).toBe("the beach one");
  });
});
