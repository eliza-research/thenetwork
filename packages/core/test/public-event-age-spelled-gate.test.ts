import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge spelled age gates", () => {
  it("reads over, under and must-be spelled gates like the numeric forms", () => {
    expect(listedEventMinimumAge({ title: "Social", description: "Over twenty-one only." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Social", description: "No one under eighteen." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Social", description: "Must be twenty-one to enter." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Social", description: "Under eighteen will not be admitted." })).toBe(18);
  });
  it("keeps the spelled forms that already read and plain listings at zero", () => {
    expect(listedEventMinimumAge({ title: "Social", description: "Twenty-one and older." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Social", description: "Eighteen and over only." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Book club", description: "Over twenty-one people expected." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "All ages welcome." })).toBe(0);
  });
});
