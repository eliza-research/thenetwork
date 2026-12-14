import { describe, expect, it } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("resolveDesireLane separator spellings", () => {
  it("reads a spaced spelling of a hyphenated keyword", () => {
    expect(resolveDesireLane({ objective: "looking for a co founder" })).toBe("cofounder_venture");
    expect(resolveDesireLane({ appId: "friends", objective: "short term work" })).toBe("peon_gigs");
  });

  it("reads a hyphenated spelling of a spaced keyword", () => {
    expect(resolveDesireLane({ appId: "friends", objective: "a side-hustle" })).toBe("peon_gigs");
    expect(resolveDesireLane({ appId: "peon", objective: "board-game night" })).toBe("ideal_friends");
    expect(resolveDesireLane({ desireId: "co_founder" })).toBe("cofounder_venture");
  });

  it("keeps the spellings that already resolved", () => {
    expect(resolveDesireLane({ objective: "looking for a co-founder" })).toBe("cofounder_venture");
    expect(resolveDesireLane({ objective: "looking for a cofounder" })).toBe("cofounder_venture");
    expect(resolveDesireLane({ appId: "peon", objective: "board game night" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "something else entirely" })).toBe("ideal_friends");
  });
});
