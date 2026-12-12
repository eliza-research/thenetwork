import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("sanitizeArrivalCue multiword and hyphenated last names", () => {
  test("separator variants of a multiword last name are stripped", () => {
    expect(sanitizeArrivalCue("with De La Cruz by the door", ["De La Cruz"])).toBe("with by the door");
    expect(sanitizeArrivalCue("with de-la-cruz by the door", ["De La Cruz"])).toBe("with by the door");
    expect(sanitizeArrivalCue("with DeLaCruz by the door", ["De La Cruz"])).toBe("with by the door");
  });

  test("a hyphenated last name typed with a space or joined is stripped", () => {
    expect(sanitizeArrivalCue("with Garcia Lopez by the door", ["Garcia-Lopez"])).toBe("with by the door");
    expect(sanitizeArrivalCue("with GarciaLopez by the door", ["Garcia-Lopez"])).toBe("with by the door");
  });

  test("a longer different word is kept", () => {
    expect(sanitizeArrivalCue("near the Delacruzson mural", ["De La Cruz"])).toBe("near the Delacruzson mural");
    expect(sanitizeArrivalCue("by the door", ["Garcia-Lopez"])).toBe("by the door");
  });
});
