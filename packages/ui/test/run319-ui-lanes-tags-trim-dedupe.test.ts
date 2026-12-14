import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

describe("ui-lanes-tags-trim-dedupe", () => {
  test("ui-lanes-tags-trim-dedupe", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ hasAccount: true, held: false, enabledDomains: [], availableDomains: [], tags: [" hiking ", "hiking", ""] }), { status: 200 }));
    expect((await readLanes()).tags).toEqual(["hiking"]);
  });
});
