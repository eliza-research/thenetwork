import { describe, expect, test } from "vitest";
import { saveLanes } from "../src/api/lanes.ts";

describe("ui-lanes-save-duplicate-domains", () => {
  test("ui-lanes-save-duplicate-domains", async () => {
    let sent = ""; globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = init.body; return new Response(JSON.stringify({ enabledDomains: [], availableDomains: [], blocked: [] }), { status: 200 }); }) as never;
    await saveLanes(["dating", "dating", "friendship"] as never, ["business", "business"] as never); expect(JSON.parse(sent)).toEqual({ enable: ["dating", "friendship"], disable: ["business"] }); await saveLanes(["dating", "friendship"] as never, ["dating", "dating"] as never); expect(JSON.parse(sent)).toEqual({ enable: ["friendship"], disable: ["dating"] });
  });
});
