import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-just-also", () => {
  test("eng-tokenize-stop-just-also", () => {
    expect(tokenize("just coffee")).toEqual(["coffee"]);
    expect(tokenize("also coffee")).toEqual(["coffee"]);
    expect(tokenize("even coffee")).toEqual(["coffee"]);
    expect(tokenize("just also coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
