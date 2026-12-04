import { describe, expect, test } from "vitest";
import { areaOf, extractProfile } from "../src/classify.ts";

describe("a home place the Network does not know, said in lowercase", () => {
  test("lowercase borough and city statements read as an unknown home place", () => {
    for (const text of [
      "i live in brooklyn",
      "based in jersey city",
      "i'm in queens",
      "i'm in long island",
      "i'm in new jersey",
      "i live in the bronx",
      "based in brooklyn, mostly",
    ]) {
      expect(areaOf(text), text).toEqual({ unknown: true });
      expect(extractProfile(text).areaUnknown, text).toBe(true);
    }
  });

  test("the capitalized forms keep reading as before", () => {
    expect(areaOf("I live in Brooklyn")).toEqual({ unknown: true });
    expect(areaOf("based in Jersey City")).toEqual({ unknown: true });
    expect(areaOf("I'm in Queens")).toEqual({ unknown: true });
  });

  test("a known neighborhood still reads as that neighborhood", () => {
    expect(areaOf("i live in bushwick")).toEqual({ area: "Bushwick" });
    expect(areaOf("i'm around astoria")).toEqual({ area: "Astoria" });
  });

  test("living in a state of mind is not a home place", () => {
    expect(areaOf("i live in fear")).toEqual({});
    expect(areaOf("i live in a small apartment")).toEqual({});
    expect(areaOf("i live in the moment")).toEqual({});
  });

  test("joining a plan or a school year is not a home place", () => {
    expect(areaOf("I'm in for Saturday, out for Sunday")).toEqual({});
    expect(areaOf("yeah im in lol")).toEqual({});
    expect(areaOf("I'm in middle school")).toEqual({});
    expect(areaOf("i'm in my 30s")).toEqual({});
    expect(areaOf("i used to live in astoria")).toEqual({});
  });
});
