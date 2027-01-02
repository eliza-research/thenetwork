import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge hyphen-up form", () => {
  it("reads 21-up and 18-up as minimum ages like 21 and up", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social 21 and up" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "21-up event" })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "18-up only" })).toBe(18);
  });

  it("does not read a ticket count or follow-up as an age", () => {
    expect(listedEventMinimumAge({ title: "Gallery night", description: "21-up tickets left" })).toBe(0);
    expect(listedEventMinimumAge({ title: "Follow-up social" })).toBe(0);
  });
});

it.each(["21-up %", "21-up percent", "$21-up", "21-up items"])("does not treat a price or count as an age: %s", title => {
  expect(listedEventMinimumAge({ title })).toBe(0);
});
