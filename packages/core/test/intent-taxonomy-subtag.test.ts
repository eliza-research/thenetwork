import { describe, expect, it } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("resolveDesireLane sub-tag desire ids", () => {
  it("reads a taxonomy sub-tag as its lane", () => {
    expect(resolveDesireLane({ desireId: "park_cleanup" })).toBe("community_volunteers");
    expect(resolveDesireLane({ desireId: "job_search" })).toBe("money_work");
    expect(resolveDesireLane({ desireId: "technical_cofounder" })).toBe("cofounder_venture");
  });
});
