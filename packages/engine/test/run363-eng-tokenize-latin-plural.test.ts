import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-latin-plural", () => {
  test("eng-tokenize-latin-plural", () => {
    expect(tokenize("cacti fungi")).toEqual(["cactus", "fungus"]);
    expect(tokenize("syllabi trails")).toEqual(["syllabus", "trail"]);
  });
});
