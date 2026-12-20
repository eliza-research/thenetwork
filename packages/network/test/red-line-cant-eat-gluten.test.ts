import { expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

test("reads can't eat gluten as a gluten-free red line", () => {
  for (const text of ["I can't eat gluten", "I cannot have gluten", "gluten makes me sick"]) {
    expect(extractRedLineTags(text)).toContain("gluten_free");
  }
});

test("keeps benign and third-person gluten forms unread", () => {
  expect(extractRedLineTags("I can eat gluten fine")).toEqual([]);
  expect(extractRedLineTags("my sister can't eat gluten")).toEqual([]);
  expect(extractRedLineTags("I love gluten")).toEqual([]);
});
