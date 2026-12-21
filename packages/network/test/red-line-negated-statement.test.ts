import { expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

test.each([
  ["not daytime only", "daytime_only"],
  ["daytime only doesn't work for me", "daytime_only"],
  ["I don't want women only", "women_only"],
  ["women only doesn't work for me", "women_only"],
  ["I don't need quiet places", "low_noise"],
  ["quiet places are not for me", "low_noise"],
  ["I don't avoid bars", "strict_sober"],
  ["no wheelchair needed", "wheelchair"],
  ["wheelchair not needed", "wheelchair"],
  ["daytime only, doesn't work for me", "daytime_only"],
  ["women only, doesn't work for me", "women_only"],
] as const)("does not store a negated red line from %j", (text, tag) => {
  expect(extractRedLineTags(text)).not.toContain(tag);
});

test.each([
  ["daytime only please", "daytime_only"],
  ["women only please", "women_only"],
  ["I need quiet places", "low_noise"],
  ["no loud places", "low_noise"],
  ["no alcohol", "strict_sober"],
  ["I don't drink", "non_drinker"],
  ["No I don't drink", "non_drinker"],
  ["wheelchair accessible please", "wheelchair"],
  ["not only halal but also kosher", "halal"],
] as const)("still stores a stated red line from %j", (text, tag) => {
  expect(extractRedLineTags(text)).toContain(tag);
});
