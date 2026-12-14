import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge spelled ages beyond eighteen/twenty-one", () => {
  it("reads spelled and-older / plus gates at any age", () => {
    expect(listedEventMinimumAge({ title: "Teen social", description: "Sixteen and older." })).toBe(16);
    expect(listedEventMinimumAge({ title: "Singles social", description: "Twenty-five and older." })).toBe(25);
    expect(listedEventMinimumAge({ title: "Singles social", description: "Thirty plus." })).toBe(30);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Eighteen and over only." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Social", description: "Twenty-one and older." })).toBe(21);
  });
  it("reads spelled minimum-age, range, and entry gates", () => {
    expect(listedEventMinimumAge({ title: "Workshop", description: "Minimum age sixteen." })).toBe(16);
    expect(listedEventMinimumAge({ title: "Youth club", description: "Ages thirteen to seventeen." })).toBe(13);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No one under sixteen." })).toBe(16);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "You must be sixteen to enter." })).toBe(16);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Above the age of sixteen with a guardian." })).toBe(16);
  });
  it("keeps counts and all-ages listings unread", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "All ages welcome." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Math night", description: "One plus one, explained." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Market", description: "Twenty-five plus vendors." })).toBe(0);
  });
});
