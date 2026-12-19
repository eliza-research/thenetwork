import { expect, test } from "vitest";
import { ServiceClient } from "../src/sources/service.ts";

test("a service report with no real timestamp is dropped, not read as the epoch", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    ok: true,
    reports: [
      { id: "r1", kind: "harassment", reporterId: "s1", subjectId: "s3", at: 1_700_000_000_000, status: "open", priorReports: 2 },
      { id: "r2", kind: "lying", reporterId: "s1", subjectId: "s3", at: null, status: "open" },
      { id: "r3", kind: "lying", reporterId: "s1", subjectId: "s3", at: "", status: "open" },
      { id: "r4", kind: "lying", reporterId: "s1", subjectId: "s3", at: true, status: "open", priorReports: null },
      { id: "r5", kind: "lying", reporterId: "s1", subjectId: "s3", at: 1_700_000_100_000, status: "open", priorReports: "3" },
    ],
  })) as typeof fetch;
  try {
    const client = new ServiceClient({ url: "http://service.test", token: "t" });
    const reports = await client.reports();
    expect(Array.isArray(reports) && reports.map(r => [r.id, r.at, r.priorReports ?? null])).toEqual([
      ["r1", 1_700_000_000_000, 2],
      ["r5", 1_700_000_100_000, null],
    ]);
  } finally {
    globalThis.fetch = original;
  }
});
