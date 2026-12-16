import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-irregular-animal-plural", () => {
  test("eng-tokenize-irregular-animal-plural", () => {
    expect(tokenize("mice geese")).toEqual(["mouse", "goose"]);
    expect(tokenize("feet teeth trails")).toEqual(["foot", "tooth", "trail"]);
  });
});
