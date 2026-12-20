import { expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

test("don't touch alcohol reads as a non-drinker red line", () => {
  for (const reply of [
    "I don't touch alcohol",
    "I never touch alcohol",
    "I do not touch alcohol",
    "I don't drink alcohol",
  ]) {
    expect(extractRedLineTags(reply), reply).toEqual(["non_drinker"]);
  }
  for (const reply of [
    "my sister doesn't touch alcohol",
    "I touch alcohol sometimes",
    "I love alcohol",
  ]) {
    expect(extractRedLineTags(reply), reply).toEqual([]);
  }
});
