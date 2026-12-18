import { afterEach, describe, expect, it, vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lanes tags", () => {
  it("a padded tag reads as the tag it names, once", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      hasAccount: true, held: false, enabledDomains: [], availableDomains: [],
      tags: [" music ", "music", "  ", "chess"],
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const result = await readLanes();
    expect(result.result).toBe("LoadMember");
    expect(result.tags).toEqual(["music", "chess"]);
  });
});
