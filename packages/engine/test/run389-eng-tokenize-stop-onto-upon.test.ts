import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-onto-upon", () => {
  test("eng-tokenize-stop-onto-upon", () => {
    expect(tokenize("onto coffee")).toEqual(["coffee"]);
    expect(tokenize("upon coffee")).toEqual(["coffee"]);
    expect(tokenize("among coffee")).toEqual(["coffee"]);
    expect(tokenize("amongst coffee")).toEqual(["coffee"]);
    expect(tokenize("onto upon coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
