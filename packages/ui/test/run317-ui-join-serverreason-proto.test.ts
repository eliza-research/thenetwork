import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-join-serverreason-proto", () => {
  test("ui-join-serverreason-proto", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ canJoin: false, phoneMasked: "***0147", membership: null, reason: "toString" }), { status: 200, headers: { "content-type": "application/json" } }));
    expect((await readSession()).reason).toBe("OtherReason");
  });
});
