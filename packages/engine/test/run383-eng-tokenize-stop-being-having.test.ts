import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-being-having", () => {
  test("eng-tokenize-stop-being-having", () => {
    expect(tokenize("being coffee")).toEqual(["coffee"]);
    expect(tokenize("having coffee")).toEqual(["coffee"]);
    expect(tokenize("being having coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
