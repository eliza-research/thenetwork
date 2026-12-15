import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-oes-plural", () => {
  test("eng-tokenize-oes-plural", () => {
    expect(tokenize("tomatoes heroes")).toEqual(["tomato", "hero"]);
    expect(tokenize("shoes trails")).toEqual(["shoe", "trail"]);
    expect(tokenize("canoes canoe")).toEqual(["canoe", "canoe"]);
    expect(tokenize("oboes oboe tomatoes")).toEqual(["oboe", "oboe", "tomato"]);
  });
});
