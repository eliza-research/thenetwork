import { describe, expect, test } from "vitest";
import { readHireEvidence } from "../src/peon-hire-dispatch.ts";

describe("net-hire-self-seat", () => {
  test("net-hire-self-seat", () => {
    const records = { intents: [], facets: [] }; expect(readHireEvidence(records as never, { id: "job:1", manager: "m1" } as never, "job:1" as never, 0, false).companyAllowed).toBe(false);
    const records2 = { intents: [], facets: [] }; expect(readHireEvidence(records2 as never, { id: "job:1", manager: "m1" } as never, "c1" as never, 0, false).companyAllowed).toBe(true);
  });
});
