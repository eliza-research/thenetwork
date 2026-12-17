import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-hence-thus", () => {
  test("eng-tokenize-stop-hence-thus", () => {
    expect(tokenize("hence coffee")).toEqual(["coffee"]);
    expect(tokenize("thus coffee")).toEqual(["coffee"]);
    expect(tokenize("thereby coffee")).toEqual(["coffee"]);
    expect(tokenize("hence thus coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
