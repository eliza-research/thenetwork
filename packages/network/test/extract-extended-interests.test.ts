import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";
describe("extractProfile extended interests", () => {
  test("extended interests are extracted, a negated one is not", () => {
    expect(extractProfile("I love woodworking and robotics").interests).toEqual(expect.arrayContaining(["woodworking", "robotics"]));
    expect(extractProfile("I am into modular synths and language exchange").interests).toEqual(expect.arrayContaining(["modular_synths", "language_exchange"]));
    expect(extractProfile("I do fermentation and backcountry travel").interests).toEqual(expect.arrayContaining(["fermentation", "backcountry_travel"]));
    expect(extractProfile("I am not into woodworking").interests).not.toContain("woodworking");
  });
});
