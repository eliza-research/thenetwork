import { describe, expect, test } from "vitest";
import { APPS } from "@thenetwork/platform/apps";
import { formatRedLineLabel, savedProfileText } from "../service/profile-read.ts";

describe("profile-read Object.prototype red-line keys", () => {
  test("formatRedLineLabel treats Object.prototype keys as plain labels rather than prototype properties", () => {
    expect(formatRedLineLabel("constructor")).toBe("constructor");
    expect(formatRedLineLabel("redline:constructor")).toBe("constructor");
    expect(formatRedLineLabel("__proto__")).toBe("__proto__");
    expect(formatRedLineLabel("redline:__proto__")).toBe("__proto__");
    expect(formatRedLineLabel("strict_sober")).toBe("alcohol-free");
    expect(formatRedLineLabel("redline:gluten_free")).toBe("gluten-free");
  });

  test("savedProfileText renders red lines named constructor or __proto__ without throwing", () => {
    const membership = {
      app: "ntwrk" as const,
      personId: "p1",
      memberId: "m1",
      state: "active" as const,
      review: null,
      firstName: "Sam",
      profile: { homeCity: "nyc", redLines: ["constructor", "__proto__", "strict_sober"] },
      joinedAt: 1,
      leftAt: null,
    };
    const rendered = savedProfileText(APPS.ntwrk, membership, 28, {
      redLines: ["redline:constructor", "redline:__proto__"],
      entityTags: ["sober", "hiking"],
    });
    expect(rendered).toContain("Red lines: constructor, __proto__, alcohol-free");
    expect(rendered).toContain("Tags: hiking");
    expect(rendered).not.toContain("Tags: sober");
  });
});
