import { expect, test } from "vitest";
import { extractProfile, extractRedLineTags, feedbackOf, isPitchSlapMessage } from "../src/classify.ts";

test.each([
  "I'm not selling my services.", "I'm not asking you to book a demo.", "I'm not looking for clients.",
  "I don't pitch my services.", "Please don't book a demo.", "I'm no longer hunting for buyers.",
])("does not flag a disavowed pitch in %j", text => {
  expect(isPitchSlapMessage(text)).toBe(false);
});

test.each([
  "Book a demo with me.", "I'm not selling my services, but book a demo with me.",
  "I am not free now so book a demo.", "I'm not only looking for clients.",
  "I'm not selling my services. Use my promo code.",
])("continues to identify a real pitch in %j", text => {
  expect(isPitchSlapMessage(text)).toBe(true);
});

test("reads complete scheduling preferences", () => {
  expect(extractProfile("weekends work for me").weekends).toBe(true);
  expect(extractProfile("groups work for me").groups).toBe(true);
  expect(extractProfile("evenings work for me").eveningsOpen).toBe(true);
  expect(extractProfile("evenings don't work for me").eveningsOpen).toBe(false);
  expect(extractProfile("weekends work poorly").weekends).toBeUndefined();
  expect(extractProfile("groups working remotely").groups).toBeUndefined();
  expect(extractProfile("groups work for my sister").groups).toBeUndefined();
  expect(extractProfile("I never said weekends work").weekends).toBeUndefined();
});

test.each(["It was really fun", "We had lots of fun", "It was very fun", "It was a lot of fun"])(
  "recognizes positive feedback in %j",
  text => expect(feedbackOf(text).sentiment).toBe("positive"),
);

test.each(["It was not really fun", "It wasn't a lot of fun", "Not lots of fun", "We didn't have a lot of fun"])(
  "does not turn a negated review into praise in %j",
  text => expect(feedbackOf(text).sentiment).not.toBe("positive"),
);

test("separates optional alcohol from a strict restriction", () => {
  expect(extractRedLineTags("sober curious, mocktail friendly")).toEqual(["alcohol_optional"]);
  expect(extractRedLineTags("sober-curious")).toEqual(["alcohol_optional"]);
  expect(extractRedLineTags("I'm sober")).toEqual(["strict_sober"]);
  expect(extractRedLineTags("women only please")).toContain("women_only");
  expect(extractRedLineTags("all ages only")).toContain("all_ages");
  expect(extractRedLineTags("I can't walk far")).toContain("low_walking");
  expect(extractRedLineTags("minimal walking please")).toContain("low_walking");
  expect(extractRedLineTags("I don't need minimal walking")).not.toContain("low_walking");
  expect(extractRedLineTags("all ages welcome at the park")).not.toContain("all_ages");
});

test("a flavored non-alcohol drink is not a non-drinker red line", () => {
  expect(extractRedLineTags("I don't drink orange juice")).not.toContain("non_drinker");
  expect(extractRedLineTags("I don't drink chocolate milk")).not.toContain("non_drinker");
  expect(extractRedLineTags("I don't drink much apple juice")).not.toContain("non_drinker");
  expect(extractRedLineTags("I don't drink orange juice or alcohol")).toContain("non_drinker");
  expect(extractRedLineTags("I don't drink")).toContain("non_drinker");
});
