import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("sanitizeArrivalCue single-letter handles and accent-variant last names", () => {
  test("a single-letter handle is stripped like a longer one", () => {
    expect(sanitizeArrivalCue("by the door @x")).toBe("by the door");
    expect(sanitizeArrivalCue("by the door @xy")).toBe("by the door");
  });

  test("a table number and a bare at-sign still read as written", () => {
    expect(sanitizeArrivalCue("table @5 near the bar")).toBe("table @5 near the bar");
    expect(sanitizeArrivalCue("meet @ 5 by the door")).toBe("meet @ 5 by the door");
  });

  test("the last name is stripped with or without its accents", () => {
    expect(sanitizeArrivalCue("with García by the door", ["Garcia"])).toBe("with by the door");
    expect(sanitizeArrivalCue("with Garcia by the door", ["García"])).toBe("with by the door");
    expect(sanitizeArrivalCue("with Garcia by the door", ["Garcia"])).toBe("with by the door");
  });

  test("a different name that merely starts the same is kept", () => {
    expect(sanitizeArrivalCue("with Garcian by the door", ["Garcia"])).toBe("with Garcian by the door");
    expect(sanitizeArrivalCue("wearing a red jacket", ["Garcia"])).toBe("wearing a red jacket");
  });
});
