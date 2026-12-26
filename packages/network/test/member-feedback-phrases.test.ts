import { expect, test } from "vitest";
import { extractCofounderDetails, feedbackOf, venueFeedbackOf } from "../src/classify.ts";

test.each([
  ["We have paying users", "revenue"], ["We have paying clients", "revenue"], ["We have paying customers", "revenue"],
  ["We shipped last month", "launched"], ["The product is in production", "launched"], ["We launched last month", "launched"],
  ["No paying users yet", undefined], ["Not shipped yet", undefined], ["Looking for paying users", undefined],
  ["I wish we had paying users", undefined], ["We shipped the package", undefined],
] as const)("reads stated product progress in %j", (text, stage) => expect(extractCofounderDetails(text).stage).toBe(stage));

test.each([
  ["It was fantastic", "positive"], ["It was wonderful", "positive"], ["She was brilliant", "positive"],
  ["It was amazing", "positive"], ["It was not fantastic", "negative"], ["It wasn't wonderful", "negative"],
  ["It was not amazing", "negative"], ["It was fine", "neutral"], ["We had an excellent waiter", "neutral"],
])("reads feedback in %j as %s", (text, sentiment) => expect(feedbackOf(text).sentiment).toBe(sentiment));

test.each(["We didn't have a fantastic time", "The staff were lovely, date was awful"])(
  "does not treat %j as praise for the meeting", text => expect(feedbackOf(text).sentiment).not.toBe("positive"),
);

test.each([
  ["lovely place", "liked"], ["charming place", "liked"], ["the place was charming", "liked"], ["cute cafe", "liked"],
  ["fun place", "liked"], ["the place was fun", "liked"], ["beautiful restaurant", "liked"], ["the place was lovely", "liked"],
  ["dirty place", "disliked"], ["the place was dirty", "disliked"], ["gross bar", "disliked"],
  ["Not a dirty place", "neutral"], ["not a fun place", "neutral"], ["the place was fine", "neutral"],
  ["The band is very loud but the venue was great", "liked"],
])("reads the venue opinion in %j as %s", (text, sentiment) => expect(venueFeedbackOf(text).venueSentiment).toBe(sentiment));

test.each([
  ["The place was so loud", "too_loud"], ["It was very noisy", "too_loud"], ["It was really loud", "too_loud"],
  ["The place was very expensive", "too_expensive"], ["It was extremely pricey", "too_expensive"],
])("reports a venue issue in %j", (text, issue) => expect(venueFeedbackOf(text).venueIssues).toEqual([issue]));

test.each(["The place was not so loud", "The place was not very expensive", "The band is very loud but the venue was great"])(
  "does not charge the venue for %j", text => expect(venueFeedbackOf(text).venueIssues).toEqual([]),
);
