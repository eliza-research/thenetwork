import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("net-arrival-unicode-last-name", () => {
  test("net-arrival-unicode-last-name", () => {
    expect(sanitizeArrivalCue("wearing red, ask for Łukasiewicz", ["Łukasiewicz"])).not.toContain("Łukasiewicz");
    expect(sanitizeArrivalCue("wearing red, ask for Smith", ["Smith"])).not.toContain("Smith");
    expect(sanitizeArrivalCue("near the Smithsonian steps", ["Smith"])).toContain("Smithsonian");
    expect(sanitizeArrivalCue("ask for Smith2 at desk", ["Smith"])).toContain("Smith2"); expect(sanitizeArrivalCue("ask for Smith_jr at desk", ["Smith"])).toContain("Smith_jr");
  });
});
