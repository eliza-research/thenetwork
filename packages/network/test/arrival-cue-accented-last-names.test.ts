import { describe, expect, it } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("sanitizeArrivalCue accented last names", () => {
  it("strips an accented last name like a plain one", () => {
    expect(sanitizeArrivalCue("by the door, José", ["José"])).toBe("by the door,");
    expect(sanitizeArrivalCue("by the bar Öztürk", ["Öztürk"])).toBe("by the bar");
  });

  it("leaves a longer name whose prefix is the last name alone", () => {
    expect(sanitizeArrivalCue("by the door Joséson", ["José"])).toBe("by the door Joséson");
  });

  it("still strips plain last names", () => {
    expect(sanitizeArrivalCue("by the door, Smith", ["Smith"])).toBe("by the door,");
  });
});
