import { describe, expect, test } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

describe("ui-lanes-domainlist-invalid", () => {
  test("ui-lanes-domainlist-invalid", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ hasAccount: true, held: false, enabledDomains: ["dating", "bogus"], availableDomains: ["dating"] }), { status: 200, headers: { "content-type": "application/json" } }));
    expect((await readLanes()).result).toBe("LoadUnreadable");
  });
});
