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
  it("reads spelled-out ages in the same minimum-age forms as digits", () => {
    for (const [description, want] of [
      ["Minimum age: eighteen", 18],
      ["Minimum age is twenty-one", 21],
      ["Age requirement: eighteen", 18],
      ["Must be eighteen to enter", 18],
      ["Must be at least twenty-one years old", 21],
      ["Guests must be twenty-one with valid ID", 21],
      ["No one under eighteen admitted", 18],
      ["Under eighteen not admitted", 18],
      ["Twenty-one years of age or older", 21],
      ["Over eighteen only", 18],
    ] as const) {
      expect(listedEventMinimumAge({ title: "Social", description }), description).toBe(want);
    }
  });
  it("does not read spelled-out counts as an age gate", () => {
    for (const description of [
      "Market with eighteen plus stalls",
      "Concert expecting twenty-one plus attendees",
      "Must be eighteen characters",
      "Minimum age: eighteen people",
      "No one under eighteen admitted free",
    ]) {
      expect(listedEventMinimumAge({ title: "Fair", description }), description).toBe(0);
    }
  });
  it("does not read a band name containing a spelled age as a gate", () => {
    expect(listedEventMinimumAge({ title: "Twenty-One Pilots tribute", description: "Live covers all evening." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Eighteen Visions tribute", description: "Live covers all evening." })).toBe(0);
  });
  it("reads a spelled-out age range like the digit range", () => {
    expect(listedEventMinimumAge({ title: "Social", description: "Ages eighteen to twenty-one." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Social", description: "Ages 18 to 21." })).toBe(18);
  });
});

it("retains listing-count exclusions while combining age restrictions", () => {
  expect(listedEventMinimumAge({ title: "Market with twenty one plus vendors" })).toBe(0);
  expect(listedEventMinimumAge({ title: "Fair with eighteen plus booths" })).toBe(0);
  expect(listedEventMinimumAge({ title: "Social", description: "Twenty-one plus only" })).toBe(21);
  expect(listedEventMinimumAge({ title: "No minors", description: "Minimum age twenty-one" })).toBe(21);
});
