import { describe, expect, test } from "vitest";
import { numbersOf } from "../src/photo-relay.ts";

describe("platform-numbersof-wrap", () => {
  test("platform-numbersof-wrap", () => {
    expect(numbersOf(1, 40)).toEqual([1]);
    expect(numbersOf(0b101, 3)).toEqual([1, 3]);
  });
});
