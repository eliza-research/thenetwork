import { describe, expect, test } from "vitest";
import { handleYcRequest } from "../src/services/yc.ts"; import { getLayer2State } from "../src/seeds/index.ts";

describe("mock-yc-intro-decided-guard", () => {
  test("mock-yc-intro-decided-guard", async () => {
    const state = { startMs: 0 } as never;
    const l2 = getLayer2State(state);
    l2.ycIntros.set("i1", { id: "i1", targetKind: "cofounder", targetId: "c1", senderName: "A", senderEmail: "a@x.local", note: "hi", status: "declined", createdAtMs: 0, updatedAtMs: 0 } as never);
    const ctx = { state, registry: { clock: { now: () => 1000 }, nextId: () => "x" }, chaos: { checkRateLimit: () => ({ result: { allowed: true } }) }, webhooks: { dispatch: async () => [] } } as never;
    const res = await handleYcRequest(ctx, new Request("http://mock.local/jobs/yc/intros/i1/accept", { method: "POST" }), new URL("http://mock.local/jobs/yc/intros/i1/accept"));
    expect(res?.response.status).toBe(409);
    expect(l2.ycIntros.get("i1")?.status).toBe("declined");
  });
});
