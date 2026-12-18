import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-off-out", () => {
  test("eng-tokenize-stop-off-out", () => {
    expect(tokenize("off coffee")).toEqual(["coffee"]);
    expect(tokenize("out coffee")).toEqual(["coffee"]);
    expect(tokenize("up coffee")).toEqual(["coffee"]);
    expect(tokenize("down coffee")).toEqual(["coffee"]);
    expect(tokenize("off out coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
