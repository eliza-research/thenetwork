import { describe, expect, test } from "vitest";
import { MemoryOAuthStore } from "../src/store.ts";

describe("mcp-store-advance-handoff-alias", () => {
  test("mcp-store-advance-handoff-alias", async () => {
    const store = new MemoryOAuthStore(); const previous = { id: "r1", browserHash: "b1", expiresAt: 100000, step: "phone", e164: null, personId: null } as never; store.requests.set("r1", previous); const handoff = { token: "original" }; expect(await store.advanceAuthRequest(previous, { e164: "+12125550101", personId: null, step: "code", handoff } as never, () => 0)).toBe(true); handoff.token = "mutated"; expect(((await store.getAuthRequest("r1"))?.handoff as { token: string }).token).toBe("original");
    const store2 = new MemoryOAuthStore(); const previous2 = { id: "r1", browserHash: "b1", expiresAt: 100000, step: "phone", e164: null, personId: null } as never; store2.requests.set("r1", previous2); expect(await store2.advanceAuthRequest(previous2, { e164: "+12125550101", personId: null, step: "code" } as never, () => 0)).toBe(true); expect((await store2.getAuthRequest("r1"))?.step).toBe("code");
  });
});
