import { describe, expect, test } from "vitest";
import { saveLanes } from "../src/api/lanes.ts";

describe("ui-lanes-save-overlap", () => {
  test("ui-lanes-save-overlap", () => {
    let sent: unknown;
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => { sent = JSON.parse(init.body); return new Response(JSON.stringify({ enabledDomains: [], availableDomains: [] }), { status: 200, headers: { "content-type": "application/json" } }); });
    await saveLanes(["dating", "dating"] as never, ["dating"] as never);
    expect(sent).toMatchObject({ enable: [], disable: ["dating"] });
  });
});
