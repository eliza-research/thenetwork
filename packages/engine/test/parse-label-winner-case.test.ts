import { describe, expect, test } from "vitest";
import { parseLabel } from "../src/packs/dating/clef-fit/fit.ts";

describe("parseLabel winner spelling", () => {
  test("a capitalised or padded side letter names that side", () => {
    expect(parseLabel({ a: "x/1.jpg", b: "y/2.jpg", winner: "A" })).toEqual({ a: "x/1.jpg", b: "y/2.jpg", winner: "a" });
    expect(parseLabel({ a: "x/1.jpg", b: "y/2.jpg", choice: " B " })).toEqual({ a: "x/1.jpg", b: "y/2.jpg", winner: "b" });
  });

  test("an exact photo id, a plain side letter and an unknown winner keep their reading", () => {
    expect(parseLabel({ a: "B", b: "y/2.jpg", winner: "B" })).toEqual({ a: "B", b: "y/2.jpg", winner: "a" });
    expect(parseLabel({ a: "x/1.jpg", b: "y/2.jpg", winner: "a" })).toEqual({ a: "x/1.jpg", b: "y/2.jpg", winner: "a" });
    expect(parseLabel({ a: "x/1.jpg", b: "y/2.jpg", winner: "c" })).toBeNull();
  });
});
