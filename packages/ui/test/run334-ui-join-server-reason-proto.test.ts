import { describe, expect, test } from "vitest";
import { readSession } from "../src/api/join.ts";

describe("ui-join-server-reason-proto", () => {
  test("ui-join-server-reason-proto", async () => {
    (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: true, status: 200, json: async () => ({ canJoin: false, phoneMasked: "(•••) •••-0132", membership: null, reason: "toString" }) }); expect((await readSession()).reason).toBe("OtherReason");
    (globalThis as { fetch?: unknown }).fetch = async () => ({ ok: true, status: 200, json: async () => ({ canJoin: false, phoneMasked: "(•••) •••-0132", membership: null, reason: "under_age" }) }); expect((await readSession()).reason).toBe("UnderAge");
  });
});
