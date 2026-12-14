import { describe, expect, test } from "vitest";
import { buildSanitizedExternalQuery } from "../src/externalRecs.ts";

describe("core-external-query-limit-nan", () => {
  test("core-external-query-limit-nan", () => {
    const base = { city: "sf", domain: "friendship", kind: "ExtPublicEvent", candidateTags: [], isMinor: false } as const; const r = buildSanitizedExternalQuery({ ...base, limit: Number.NaN }); expect(r.ok).toBe(true); if (r.ok) expect(r.query.limit).toBe(5);
    const ok = buildSanitizedExternalQuery({ ...base, limit: 100 }); expect(ok.ok).toBe(true); if (ok.ok) expect(ok.query.limit).toBe(20); const dflt = buildSanitizedExternalQuery({ ...base }); expect(dflt.ok).toBe(true); if (dflt.ok) expect(dflt.query.limit).toBe(5);
  });
});
