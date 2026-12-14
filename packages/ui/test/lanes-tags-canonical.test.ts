import { afterEach, describe, expect, it, vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

afterEach(() => vi.unstubAllGlobals());

describe("readLanes tags", () => {
  it("trims tags and lists each tag once regardless of case or padding", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      hasAccount: true, held: false, enabledDomains: [], availableDomains: [],
      tags: [" React ", "React", "react", " Go ", "go", "caf\u00E9", "cafe\u0301", "\u200BReact", "\u200B"],
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const result = await readLanes();
    expect(result.tags).toEqual(["React", "Go", "caf\u00E9"]);
  });
});
