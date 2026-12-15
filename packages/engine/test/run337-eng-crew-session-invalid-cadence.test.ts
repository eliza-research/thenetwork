import { describe, expect, test } from "vitest";
import { crewSessionPlan } from "../src/plans.ts";

describe("eng-crew-session-invalid-cadence", () => {
  test("eng-crew-session-invalid-cadence", () => {
    const crew = { handedOff: false, cadenceDays: 0, slot: { start: 0 }, members: ["a", "b", "c"], hostRotation: [], sessions: [] } as never;
    expect(crewSessionPlan({} as never, crew, 100000, undefined)).toBeNull();
    expect(crewSessionPlan({} as never, { ...(crew as object), cadenceDays: NaN } as never, 100000, undefined)).toBeNull();
    expect(crewSessionPlan({} as never, { ...(crew as object), cadenceDays: 7 } as never, NaN, undefined)).toBeNull();
    expect(crewSessionPlan({} as never, { ...(crew as object), cadenceDays: 5e-324 } as never, 100000, undefined)).toBeNull(); expect(crewSessionPlan({} as never, { ...(crew as object), cadenceDays: 1e-9 } as never, 100000, undefined)).toBeNull();
  });
});
