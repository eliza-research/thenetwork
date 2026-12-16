import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-photo-search-alias", () => {
  test("mcp-photo-search-alias", () => {
    const host = defaultApps().slop;
    const input = Object.freeze({"search": "the beach one"});
    const result = checkArgs("photo_request", input, ["slop"], host);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.words).toBe("the beach one");
    expect("search" in input).toBe(true);
    expect("words" in input).toBe(false);
    expect(checkArgs("my_photos", {"search": "the beach one"}, [host.id], host).ok).toBe(false);
    const bothResult = checkArgs("photo_request", {"search": "bogus_alias_value", "words": "the beach one"}, [host.id], host);
    expect(bothResult.ok).toBe(true);
    if (bothResult.ok) expect(bothResult.words).toBe("the beach one");
  });
});
