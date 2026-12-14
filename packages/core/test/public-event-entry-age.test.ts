import { describe, expect, it } from "vitest";
import { listedEventMinimumAge } from "../src/public-event-age.ts";

describe("listedEventMinimumAge entry-gate phrasing", () => {
  it("reads 'no entry/admission under N' as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No entry under 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "No admission under 18." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "No entry for under-21s." })).toBe(21);
  });

  it("reads a bare 'guests/attendees/you must be N' as the stated minimum", () => {
    expect(listedEventMinimumAge({ title: "Rooftop social", description: "All guests must be 21." })).toBe(21);
    expect(listedEventMinimumAge({ title: "Gallery night", description: "Attendees must be 18 to attend the late session." })).toBe(18);
    expect(listedEventMinimumAge({ title: "Comedy night", description: "You must be 21." })).toBe(21);
  });

  it("does not read counts or sizes after the same words as an age", () => {
    expect(listedEventMinimumAge({ title: "Book club", description: "Guests must be 21 people for the group rate." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Craft fair", description: "No entry under 21 inches tall for the ride." })).toBe(0);
    expect(listedEventMinimumAge({ title: "Book club", description: "All ages welcome." })).toBe(0);
  });
});
