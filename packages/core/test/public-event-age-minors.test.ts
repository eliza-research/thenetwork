import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge minors and spelled ages", () => {
  it("reads no-minors phrasing as 18", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No minors." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Minors are not admitted." })).toBe(18);
  });
  it("reads spelled-out eighteen and twenty-one", () => {
    expect(listedEventMinimumAge({ title: "Social", description: "Eighteen and over only." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Social", description: "Twenty-one and older." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Book club", description: "All ages welcome." })).toBe(0);
  });
});

it("retains listing-count exclusions while combining age restrictions", () => {
  expect(listedEventMinimumAge({ title: "Market with twenty one plus vendors" })).toBe(0);
  expect(listedEventMinimumAge({ title: "Fair with eighteen plus booths" })).toBe(0);
  expect(listedEventMinimumAge({ title: "Social", description: "Twenty-one plus only" })).toBe(21);
  expect(listedEventMinimumAge({ title: "No minors", description: "Minimum age twenty-one" })).toBe(21);
});
