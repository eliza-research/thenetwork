import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-less-least", () => {
  test("eng-tokenize-stop-less-least", () => {
    expect(tokenize("less coffee")).toEqual(["coffee"]);
    expect(tokenize("least coffee")).toEqual(["coffee"]);
    expect(tokenize("fewer coffee")).toEqual(["coffee"]);
    expect(tokenize("less least coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
