import { describe, expect, test } from "vitest";
import { spelledPhone } from "../src/relay.ts";

describe("spelledPhone", () => {
  test("a double prefix spells the repeated digit", () => {
    expect(spelledPhone("call me at five double five one two three four")).toBe(true);
    expect(spelledPhone("my number is double five five one two three four")).toBe(true);
  });

  test("a triple prefix and a doubled numeral spell their digits", () => {
    expect(spelledPhone("triple five one two three four")).toBe(true);
    expect(spelledPhone("five double 5 one two three four")).toBe(true);
  });

  test("a short doubled run is not a phone number", () => {
    expect(spelledPhone("double five")).toBe(false);
    expect(spelledPhone("we met at five thirty")).toBe(false);
    expect(spelledPhone("double trouble at five")).toBe(false);
  });
});
