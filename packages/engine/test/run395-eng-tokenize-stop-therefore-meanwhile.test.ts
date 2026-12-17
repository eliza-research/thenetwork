import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-therefore-meanwhile", () => {
  test("eng-tokenize-stop-therefore-meanwhile", () => {
    expect(tokenize("therefore coffee")).toEqual(["coffee"]);
    expect(tokenize("meanwhile coffee")).toEqual(["coffee"]);
    expect(tokenize("otherwise coffee")).toEqual(["coffee"]);
    expect(tokenize("instead coffee")).toEqual(["coffee"]);
    expect(tokenize("therefore meanwhile coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
