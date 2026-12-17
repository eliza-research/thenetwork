import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-each-every", () => {
  test("eng-tokenize-stop-each-every", () => {
    expect(tokenize("each coffee")).toEqual(["coffee"]);
    expect(tokenize("every coffee")).toEqual(["coffee"]);
    expect(tokenize("any coffee")).toEqual(["coffee"]);
    expect(tokenize("each every coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
