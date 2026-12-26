import { expect, test } from "vitest";
import { extractProfile, extractRedLineTags, feedbackOf, redLineAdditionStated, venueFeedbackOf } from "../src/classify.ts";

test.each([
  ["free in the evenings", true], ["I’m free in the evenings.", true], ["evenings are usually free", true],
  ["Evenings are tight", false], ["I am not free in the evenings", false], ["Evenings aren't usually free", false],
  ["My sister is free in the evenings", undefined], ["Are you free in the evenings?", undefined],
  ["She's free in the evenings, but evenings don't work for me", false], ["Free in the evenings if I find a sitter", undefined],
] as const)("only learns the member's own evening availability from %j", (text, open) => {
  expect(extractProfile(text).eveningsOpen).toBe(open);
});

test.each(["no stairs please", "I need no steps", "Ramp access please", "elevator access please", "I require a place with ramp access"])(
  "recognizes a step-free venue request in %j", text => expect(extractRedLineTags(text)).toContain("wheelchair"),
);

test.each([
  "I love rooftop access", "I have taken no steps toward a new job", "No steps taken yet", "I don't need ramp access",
  "My sister needs elevator access", "The place has elevator access", "Does the venue have ramp access?",
  "I don't need a place with elevator access", "I don't require ramp access", "I used to need ramp access",
])("does not infer a mobility requirement from %j", text => {
  expect(extractRedLineTags(text)).not.toContain("wheelchair");
  expect(redLineAdditionStated(text)).toBe(false);
});

test.each(["The place has closed down", "It closed down", "The place is closed", "The venue has closed down. We left."])(
  "records a reported venue closure in %j", text => expect(feedbackOf(text).venueClosed).toBe(true),
);

test.each([
  "Closed on Mondays", "Closed down on Mondays", "The place is closed down on Mondays", "The place has not closed down",
  "The place was not closed down", "My office closed down", "Has it closed down?", "The venue hasn't closed down",
])("ignores a schedule, negation or unrelated closure in %j", text => expect(venueFeedbackOf(text).venueClosed).toBe(false));

test.each(["Won't go back there", "Not going back", "I will not go back to that place", "Never going back", "It was too loud. I won't go back."])(
  "records the member's venue refusal in %j", text => expect(feedbackOf(text).notInterested).toBe(true),
);

test.each([
  "Going back there tomorrow", "Can't wait to go back", "I will not go back to work", "I'm not going back on my word",
  "My sister won't go back there", "I won't go back there if it rains", "I never said I wouldn't go back", "I wouldn't go back to work",
])("does not attach an unrelated or conditional refusal to this venue in %j", text => {
  expect(venueFeedbackOf(text).notInterested).toBe(false);
});

test("a named refusal applies only to the booked venue", () => {
  expect(feedbackOf("Not interested in Tartine Bakery, wrong vibe.").notInterested).toBe(true);
  expect(feedbackOf("I'm not interested in Pine & Oak.", [], [], "Pine & Oak").venue)
    .toMatchObject({ notInterested: true, venueSentiment: "disliked", venueIssues: [] });
  for (const text of [
    "Not interested in Tartine Bakery.", "Not interested in seeing them again.", "Not interested in Pine & Oak?",
    "My sister is not interested in Pine & Oak.", "Not interested in Pine & Oak if it's raining.",
  ]) expect(venueFeedbackOf(text, "Pine & Oak").notInterested, text).toBe(false);
});

test.each(["I need no steps", "I require ramp access", "I need a venue with elevator access"])(
  "accepts an explicit access requirement from chat in %j", text => expect(redLineAdditionStated(text)).toBe(true),
);

test("separates other people's access, questions and feedback about the other person", () => {
  expect(extractRedLineTags("I need ramp access for my sister")).not.toContain("wheelchair");
  expect(venueFeedbackOf("The venue closed down?").venueClosed).toBe(false);
  expect(venueFeedbackOf("The place is closed down on weekends").venueClosed).toBe(false);
  expect(venueFeedbackOf("Not interested in seeing them again. The place was great.").venueSentiment).toBe("liked");
  expect(venueFeedbackOf("The venue was lovely, but I won't go back there.").venueSentiment).toBe("disliked");
});
