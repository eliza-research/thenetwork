import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-albeit-despite", () => {
  test("eng-tokenize-stop-albeit-despite", () => {
    expect(tokenize("albeit coffee")).toEqual(["coffee"]);
    expect(tokenize("despite coffee")).toEqual(["coffee"]);
    expect(tokenize("whereas coffee")).toEqual(["coffee"]);
    expect(tokenize("albeit despite coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
