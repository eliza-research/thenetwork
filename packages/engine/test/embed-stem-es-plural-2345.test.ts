import { describe, expect, test } from "vitest";
import { tokenize } from "../src/embed.ts";

describe("tokenize -es plurals", () => {
  test("an -es plural stems to its singular, like a plain -s plural", () => {
    expect(tokenize("classes boxes watches dishes buses")).toEqual(["class", "box", "watch", "dish", "bus"]);
    expect(tokenize("class box watch dish bus")).toEqual(["class", "box", "watch", "dish", "bus"]);
  });

  test("words that merely end in s keep stemming as before", () => {
    expect(tokenize("shoes trails glass")).toEqual(["shoe", "trail", "glass"]);
  });
});
