import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a review sends seconds spent only when it is a real number", async () => {
  const original = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    bodies.push(JSON.parse(init?.body ?? "{}") as Record<string, unknown>);
    return Response.json({ ok: true });
  }) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    for (const secondsSpent of [42, null, "", true, "abc"] as unknown[]) {
      await client.review("staff-1", { type: "review", oppId: "opp-1", decision: "approve", secondsSpent } as never);
    }
    expect(bodies.map(b => b.secondsSpent)).toEqual([42, undefined, undefined, undefined, undefined]);
  } finally {
    globalThis.fetch = original;
  }
});
