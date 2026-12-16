import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-children-people", () => {
  test("eng-tokenize-children-people", () => {
    expect(tokenize("children women")).toEqual(["child", "woman"]);
    expect(tokenize("trails")).toEqual(["trail"]);
  });
});
