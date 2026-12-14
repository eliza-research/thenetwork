import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("tokenize-plural-stem", () => {
  test("tokenize-plural-stem", () => {
    expect(tokenize("parties")).toEqual(tokenize("party"));
    expect(tokenize("classes")).toEqual(tokenize("class"));
    expect(tokenize("runners")).toEqual(["runner"]);
  });
});
