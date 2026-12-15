import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("eng-tokenize-ches-xes-plural", () => {
  test("eng-tokenize-ches-xes-plural", () => {
    expect(tokenize("watches boxes dishes")).toEqual(["watch", "box", "dish"]);
    expect(tokenize("trails")).toEqual(["trail"]);
  });
});
