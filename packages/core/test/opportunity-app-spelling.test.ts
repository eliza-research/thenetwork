import { describe, expect, test } from "vitest";
import { evaluateOpportunityRoute } from "../src/externalRecs.ts";
describe("evaluateOpportunityRoute app spelling", () => {
  test("padded capitalised ntwrk routes hybrid like the canonical spelling", () => {
    const base = { age: 30, qualifiedLocalCount: 3, bestInNetworkScore: 0, waitHours: 0, canPublishExternalEvent: true, anchorOptIn: true };
    expect(evaluateOpportunityRoute({ ...base, app: "ntwrk" } as never).route).toBe("hybrid_external_event");
    expect(evaluateOpportunityRoute({ ...base, app: " NTWRK " } as never).route).toBe("hybrid_external_event");
  });
});
