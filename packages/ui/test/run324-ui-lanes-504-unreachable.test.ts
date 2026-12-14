import { describe, expect, test } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

describe("ui-lanes-504-unreachable", () => {
  test("ui-lanes-504-unreachable", async () => {
    globalThis.fetch = (async () => new Response("{}", { status: 504 })) as never;
    await expect(readLanes()).resolves.toMatchObject({ result: "LoadUnreadable" });
    globalThis.fetch = (async () => new Response(JSON.stringify({ hasAccount: true, held: false, enabledDomains: [], availableDomains: [] }), { status: 200 })) as never;
    await expect(readLanes()).resolves.toMatchObject({ result: "LoadMember" });
  });
});
