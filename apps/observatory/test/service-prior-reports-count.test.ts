import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a service report keeps a prior-report count only when it is a real count", async () => {
  const original = globalThis.fetch;
  const row = (id: string, priorReports: unknown) => ({ id, kind: "other", reporterId: "a", subjectId: "b", at: 1_900_000_000_000, status: "open", priorReports });
  globalThis.fetch = (async () => Response.json({
    ok: true,
    reports: [row("r1", 3), row("r2", 0), row("r3", null), row("r4", ""), row("r5", true), row("r6", -2), row("r7", 2.5)],
  })) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    const out = await client.reports();
    expect(Array.isArray(out) && out.map(r => r.priorReports)).toEqual([3, 0, undefined, undefined, undefined, undefined, undefined]);
  } finally {
    globalThis.fetch = original;
  }
});
