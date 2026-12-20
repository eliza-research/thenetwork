import { afterEach, describe, expect, it, vi } from "vitest";
import { readLanes } from "../src/api/lanes.ts";

const jsonAnswer = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
afterEach(() => { vi.unstubAllGlobals(); });

describe("lanes domains answer", () => {
  it("an unknown enabled lane makes the answer unreadable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ hasAccount: true, held: false, enabledDomains: ["love", "bogus"], availableDomains: ["love", "friendship"] })));
    await expect(readLanes()).resolves.toMatchObject({ result: "LoadUnreadable", enabledDomains: [] });
  });
  it("known lanes still read as a member", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonAnswer({ hasAccount: true, held: false, enabledDomains: ["love", "love"], availableDomains: ["love", "friendship"] })));
    await expect(readLanes()).resolves.toMatchObject({ result: "LoadMember", enabledDomains: ["love"] });
  });
});
