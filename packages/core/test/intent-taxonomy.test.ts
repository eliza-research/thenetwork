import { describe, expect, it } from "vitest";
import { resolveDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("resolveDesireLane keyword matching", () => {
  it("does not read a keyword inside an unrelated word", () => {
    expect(resolveDesireLane({ objective: "help me update my profile" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "candidate for a board seat" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "a party for smart people" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "brunch on Sunday" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "skill exchange circle" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "campaign organizers" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "campaign kickoff" })).toBe("ideal_friends");
  });

  it("still reads whole keywords and their inflections", () => {
    expect(resolveDesireLane({ objective: "campaign volunteers" })).toBe("community_volunteers");
    expect(resolveDesireLane({ objective: "looking for a date" })).toBe("soulmate_dating");
    expect(resolveDesireLane({ objective: "dates and singles" })).toBe("soulmate_dating");
    expect(resolveDesireLane({ objective: "new friends for board games" })).toBe("ideal_friends");
    expect(resolveDesireLane({ objective: "hiking trails" })).toBe("sport_wellness_crew");
    expect(resolveDesireLane({ objective: "galleries and museums" })).toBe("bespoke_irl_experience");
    expect(resolveDesireLane({ objective: "fundraising dinner" })).toBe("investors_patrons");
    expect(resolveDesireLane({ objective: "artist designer musician" })).toBe("creative_collab");
    expect(resolveDesireLane({ objective: "campaign volunteers" })).toBe("community_volunteers");
  });
});
