import { describe, expect, test } from "vitest";
import { ReviewPerson } from "../src/components/console/ReviewCard.tsx";

describe("ui-review-person-duplicate-flags", () => {
  test("ui-review-person-duplicate-flags", () => {
    { const out = JSON.stringify(ReviewPerson({ name: "Maya", flags: [{ tone: "warn", label: "Hold" }, { tone: "warn", label: "Hold" }], wants: " ", told: " " } as never)); expect(out.split("Hold").length - 1).toBe(1); expect(out).not.toContain("wants:"); expect(out).not.toContain("told:"); }
    { const out = JSON.stringify(ReviewPerson({ name: "Maya", flags: [{ tone: "warn", label: "Hold" }], wants: "quiet plans" } as never)); expect(out).toContain("Hold"); expect(out).toContain("quiet plans"); }
    { const out = JSON.stringify(ReviewPerson({ name: "Maya", flags: [{ tone: "warn", label: "Hold" }, { tone: "warn", label: " Hold " }] } as never)); expect(out.split("Hold").length - 1).toBe(1); }
  });
});
