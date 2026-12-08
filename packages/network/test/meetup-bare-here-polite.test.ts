import { describe, expect, test } from "vitest";
import { parseArrivalText } from "../src/meetup-coord.ts";

describe("bare here arrival with a polite head or tail", () => {
  test("reads a direct bare here arrival framed politely", () => {
    for (const text of [
      "here",
      "here!",
      "thanks, here",
      "here, thanks",
      "thank you, here",
      "thanks, here!",
      "here thanks",
      "thanks here",
      "thx, here",
      "here, thx",
      "here, please",
      "here, thank you so much.",
      "thanks so much, here",
      "here, thanks a lot",
      "here,thanks",
      "HERE,THX!",
      "here! Thanks.",
      "here. thanks",
      "please, here",
      "pls, here",
      "ty, here",
      "here, ty",
      "here, pls",
    ]) {
      expect(parseArrivalText(text), text).toMatchObject({ state: "arrived" });
    }
  });

  test("keeps quoted, conditional, and non-arrival here texts unread", () => {
    for (const text of [
      "she said here, thanks",
      "here tomorrow, thanks",
      "thanks, here tomorrow",
      "here, thanks for the invite",
      "if here, thanks",
      "thanks, here yesterday",
      "here we go, thanks",
      "are you here, thanks?",
    ]) {
      expect(parseArrivalText(text), text).toBeUndefined();
    }
  });
});
