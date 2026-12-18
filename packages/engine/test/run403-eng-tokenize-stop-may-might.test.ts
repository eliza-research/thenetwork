import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-stop-may-might", () => {
  test("eng-tokenize-stop-may-might", () => {
    expect(tokenize("may coffee")).toEqual(["coffee"]);
    expect(tokenize("might coffee")).toEqual(["coffee"]);
    expect(tokenize("ought coffee")).toEqual(["coffee"]);
    expect(tokenize("may might coffee")).toEqual(["coffee"]);
    expect(tokenize("someone coffee")).toEqual(["coffee"]);
  });
});
