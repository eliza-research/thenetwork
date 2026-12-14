import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("firstPerson spellings", () => {
  test("capitalised and negated openings convert", () => {
    expect(firstPerson("Is a nurse who works nights")).toBe("I'm a nurse who works nights");
    expect(firstPerson("Has a dog named Pepper")).toBe("I have a dog named Pepper");
    expect(firstPerson("isn't ready to date yet")).toBe("I'm not ready to date yet");
    expect(firstPerson("hasn’t told anyone yet")).toBe("I haven't told anyone yet");
  });

  test("curly apostrophes inside the fact convert and plain facts are unchanged in shape", () => {
    expect(firstPerson("is going through a move and doesn’t drive")).toBe("I'm going through a move and don't drive");
    expect(firstPerson("has a garden and avoids crowds")).toBe("I have a garden and avoid crowds");
  });
});
