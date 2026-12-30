import { expect, test } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";

const dealbreakers = (messages: string[]) => extractLoveProfile(messages).dealbreakers.map(d => d.value);

test("the last dealbreaker statement in a message wins", () => {
  // A retraction later in the same message withdraws the dealbreaker just stated.
  expect(dealbreakers(["no smokers, actually smoking is fine"])).toEqual([]);
  expect(dealbreakers(["no smokers, actually no dealbreakers"])).toEqual([]);
  expect(extractLoveProfile(["no smokers, actually no dealbreakers"]).noDealbreakers?.value).toBe(true);
  // Stating it again after a retraction keeps it.
  expect(dealbreakers(["smoking is fine, actually no smokers"])).toEqual(["smoker"]);
  expect(dealbreakers(["no dealbreakers, actually no smokers"])).toEqual(["smoker"]);
  expect(extractLoveProfile(["no dealbreakers, actually no smokers"]).noDealbreakers).toBeUndefined();
  // Retracting one dealbreaker leaves the others stated in the same message.
  expect(dealbreakers(["no smokers and no heavy drinkers, actually smoking is fine"])).toEqual(["heavy_drinker"]);
  // A later explicit list restates it after an earlier add + retraction in one message.
  expect(dealbreakers(["No smokers. Smoking is fine. Dealbreakers: smokers."])).toEqual(["smoker"]);
  expect(dealbreakers(["No smokers. No dealbreakers. Dealbreakers: smokers."])).toEqual(["smoker"]);
  // Cross-message correction keeps working as before.
  expect(dealbreakers(["no smokers", "actually smoking is fine"])).toEqual([]);
  expect(dealbreakers(["no smokers"])).toEqual(["smoker"]);
});
