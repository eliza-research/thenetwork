import { describe, expect, it } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("resolveDesireLane negated keywords", () => {
  it("does not resolve a lane from a keyword the objective refuses", () => {
    expect(resolveDesireLane({ objective: "not dating" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "not dating, looking for friends" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "dating, not friends" })).toBe("soulmate_dating");
    expect(resolveDesireLane({ objective: "no job search, just board games" })).toBe("ideal_friends");
  });

  it("still resolves an affirmed keyword after a negation elsewhere", () => {
    expect(resolveDesireLane({ objective: "not only dating, also romance" })).toBe("soulmate_dating");
    expect(resolveDesireLane({ objective: "looking for a date" })).toBe("soulmate_dating");
  });
});
