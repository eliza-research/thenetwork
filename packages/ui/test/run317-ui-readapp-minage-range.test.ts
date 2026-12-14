import { describe, expect, test } from "vitest";
import { readApp } from "../src/api/join.ts";

describe("ui-readapp-minage-range", () => {
  test("ui-readapp-minage-range", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ joinMode: "open", minJoinAge: -5 }), { status: 200, headers: { "content-type": "application/json" } }));
    expect(await readApp()).toEqual({ read: false, unreachable: false });
  });
});
