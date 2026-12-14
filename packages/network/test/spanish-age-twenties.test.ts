import { describe, expect, it } from "vitest";
import { ageAnswer } from "../src/classify.ts";

describe("Spanish spelled ages in the twenties", () => {
  it("reads veintiuno..veintinueve as an age answer", () => {
    expect(ageAnswer("tengo veinticinco años")).toBe(25);
    expect(ageAnswer("veintinueve años")).toBe(29);
    expect(ageAnswer("tengo veintiuno años")).toBe(21);
    expect(ageAnswer("tengo veinte años")).toBe(20);
  });
});
