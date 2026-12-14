import { describe, expect, test } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";

const radius = (text: string) =>
  extractSlopProfile([{ text, asked: "distance" }]).distance?.value;

describe("spelled hundred dating radius", () => {
  test("reads a compound hundred as its full amount, not its tail", () => {
    expect(radius("within one hundred and fifty miles")).toEqual({ mode: "radius", miles: 150 });
    expect(radius("within a hundred and twenty-one miles")).toEqual({ mode: "radius", miles: 121 });
    expect(radius("within one hundred fifty miles")).toEqual({ mode: "radius", miles: 150 });
  });

  test("reads two hundred at the radius bound", () => {
    expect(radius("within two hundred miles")).toEqual({ mode: "radius", miles: 200 });
  });

  test("a compound past the bound is not read as its tail", () => {
    expect(radius("within two hundred and five miles")).toBeUndefined();
    expect(radius("within three hundred and five miles")).toBeUndefined();
  });

  test("keeps the plain hundred and digit readings", () => {
    expect(radius("within one hundred miles")).toEqual({ mode: "radius", miles: 100 });
    expect(radius("within a hundred miles")).toEqual({ mode: "radius", miles: 100 });
    expect(radius("within 150 miles")).toEqual({ mode: "radius", miles: 150 });
    expect(radius("within fifty miles")).toEqual({ mode: "radius", miles: 50 });
  });
});
