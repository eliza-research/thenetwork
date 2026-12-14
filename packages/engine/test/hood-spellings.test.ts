import { describe, expect, test } from "vitest";
import { hood } from "../src/packs/friendship/geo.ts";

describe("hood spellings", () => {
  test("padded, hyphenated, and upper-case id spellings resolve", () => {
    expect(hood(" Upper West Side ")?.name).toBe("Upper West Side");
    expect(hood("upper-west-side")?.name).toBe("Upper West Side");
    expect(hood("UPPER_WEST_SIDE")?.name).toBe("Upper West Side");
    expect(hood("Bedford-Stuyvesant")?.name).toBe("Bedford-Stuyvesant");
    expect(hood("bedford_stuyvesant")?.name).toBe("Bedford-Stuyvesant");
    expect(hood("St. George")?.name).toBe("St. George");
    expect(hood("st-george")?.name).toBe("St. George");
  });

  test("canonical spellings resolve and unknown areas do not", () => {
    expect(hood("upper_west_side")?.name).toBe("Upper West Side");
    expect(hood("Williamsburg")?.name).toBe("Williamsburg");
    expect(hood("Nowhere Town")).toBeUndefined();
    expect(hood(undefined)).toBeUndefined();
  });
});
