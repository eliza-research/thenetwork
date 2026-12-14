import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import { readApp } from "../src/api/join.ts";

describe("ui-readapp-min-age-range", () => {
  test("ui-readapp-min-age-range", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ joinMode: "open", minJoinAge: -5 }), { status: 200, headers: { "content-type": "application/json" } }));
    await expect(readApp()).resolves.toEqual({ read: false, unreachable: false });
    vi.unstubAllGlobals();
  });
});
