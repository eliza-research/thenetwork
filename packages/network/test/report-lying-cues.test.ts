import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("lying report cues", () => {
  it("reads every way a report names lying as lying, from one table", () => {
    const lying = [
      "he was dishonest about his age",
      "she was deceitful from the start",
      "his profile was deceptive",
      "he was untruthful about where he lives",
      "she wasn't honest about her job",
      "he deceived me about being divorced",
      "the whole thing was deception",
      "she misled me about her age",
      "he had a misleading profile",
      "she misrepresented herself completely",
      "he was catfishing me",
      "he pretended to be single",
      "she pretended she was a doctor",
      "he is not who he claimed to be",
      "he wasn't actually single",
      "she has a fiance she never mentioned",
      "he is engaged to someone else",
      "she is in a relationship with someone else",
      "he was dating someone else the whole time",
      "she was cheating on her husband",
      "he hid his marriage from me",
      "she has a secret boyfriend",
      "he was living a double life",
      "she used stolen photos",
      "he used someone else's photos",
      "the photos were of someone else",
      "the pictures were not him",
      "she is not the person in the photos",
      "he looked nothing like his photos",
      "she was nothing like her profile",
      "his photos were from ten years ago",
      "he turned out to be an impostor",
      "she was impersonating someone",
      "he gave me a false name",
      "she invented a job she never had",
      "he made up stories about his life",
      "everything he told me was a lie",
      "it was all lies",
      "her stories didn't add up",
      "he lied about his height",
      "she was a catfish",
      "he is married with kids",
      "he never deceived me before, but he lied about his age",
    ];
    for (const text of lying) expect(reportKindOf(text), text).toBe("lying");
  });

  it("keeps honest reports and denials as other", () => {
    const benign = [
      "he was honest about his age",
      "her photos looked just like her",
      "he is single and said so upfront",
      "she told me she was divorced last year",
      "he never deceived me",
      "he never once deceived me",
      "she wasn't dishonest at all",
      "she is not in any way dishonest",
      "he wasn't deceitful",
      "she never misled me",
      "there was no deception",
      "he showed me recent photos of himself",
      "we had a good time and he was kind",
      "she said she works as a doctor and she does",
      "he introduced me to his sister",
      "the photos were from last summer",
      "she was honest that she is seeing other people",
      "he pretended to like the movie to be polite",
      "her story was consistent every time",
      "he told the truth about his job",
      "she is engaged and told me on the first date",
      "he mentioned his ex-girlfriend once",
      "the date was pleasant and she was polite",
    ];
    for (const text of benign) expect(reportKindOf(text), text).toBe("other");
  });
});
