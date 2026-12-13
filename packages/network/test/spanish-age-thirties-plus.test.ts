import { describe, expect, it } from "vitest";
import { ageAnswer, agesStated } from "../src/classify.ts";

describe("Spanish spelled ages from thirty up", () => {
  it("reads treinta..noventa compounds and cien as an age answer", () => {
    expect(ageAnswer("tengo treinta años")).toBe(30);
    expect(ageAnswer("treinta y cinco años")).toBe(35);
    expect(ageAnswer("tengo cuarenta y dos años")).toBe(42);
    expect(ageAnswer("tengo noventa y nueve años")).toBe(99);
    expect(ageAnswer("tengo cien años")).toBe(100);
    expect(ageAnswer("tengo veintiún años")).toBe(21);
    expect(ageAnswer("tengo treinta y un años")).toBe(31);
  });
  it("reads a stated age in a sentence like the digit form", () => {
    expect(agesStated("tengo treinta y cinco años y vivo en Austin").age).toBe(35);
    expect(agesStated("tengo 35 años y vivo en Austin").age).toBe(35);
  });
  it("does not read invalid compounds or another person's age", () => {
    expect(ageAnswer("tengo treinta y diez años")).toBeUndefined();
    expect(ageAnswer("tengo treinta y cero años")).toBeUndefined();
    expect(agesStated("mi hermano tiene treinta años").age).toBeUndefined();
    expect(ageAnswer("tengo un años")).toBeUndefined();
  });
});
