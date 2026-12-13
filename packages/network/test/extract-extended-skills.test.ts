import { describe, expect, test } from "vitest";
import { extractProfile } from "../src/classify.ts";
describe("extractProfile extended skills", () => {
  test("case", () => {
    expect(extractProfile("I am a woodworker and a bike mechanic").skills).toEqual(expect.arrayContaining(["woodworker", "bike_mechanic"]));
    expect(extractProfile("I am a native Spanish speaker").skills).toContain("spanish_native");
    expect(extractProfile("I am a cinematographer and songwriter").skills).toEqual(expect.arrayContaining(["cinematographer", "songwriter"]));
    expect(extractProfile("I am looking for a woodworker").skills).not.toContain("woodworker");
  });
});
