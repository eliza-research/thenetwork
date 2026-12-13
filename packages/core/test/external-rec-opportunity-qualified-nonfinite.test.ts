import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute qualified count", () => {
  test("NaN qualified count still allows the day-1 external recs route, Infinity is not dense", () => {
    const base = { app: "ntwrk", age: 30, bestInNetworkScore: 0, externalRecAllowed: true, bestExternalRecScore: 600 } as never;
    const nan = evaluateOpportunityRoute({ ...(base as object), qualifiedLocalCount: Number.NaN, waitHours: 24 } as never);
    expect(nan.route).toBe("external_recs_concierge");
    expect(nan.densityTier).toBe("sparse");
    const inf = evaluateOpportunityRoute({ ...(base as object), qualifiedLocalCount: Number.POSITIVE_INFINITY, waitHours: 0 } as never);
    expect(inf.densityTier).toBe("sparse");
    const dense = evaluateOpportunityRoute({ ...(base as object), qualifiedLocalCount: 9, waitHours: 0 } as never);
    expect(dense.densityTier).toBe("dense");
  });
});
