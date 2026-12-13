import { describe, expect, test } from "vitest";
import { classifyInboundMessage, isSoftDeclineText } from "../src/inbound-classifier.ts";
import { isBareNoRefusalText, isGlobalOptOutText, isOutreachRefusalText } from "../src/policy.ts";

// Inbound refusal / hard-stop phrases must read the same when a sender writes
// them with Unicode look-alikes, leetspeak, zero-width characters, or spaced
// letters. Before the fold, "nоt interested" (Cyrillic о) classified as
// positive and "lеave me alone" (Cyrillic е) as neutral, so outreach kept
// going to someone who had refused.
describe("inbound refusal unicode fold", () => {
  test("hard-stop phrases survive look-alike spellings", () => {
    const hardStops = [
      "leave me alone",
      "lеave me alone", // Cyrillic е
      "ｌｅａｖｅ me alone", // fullwidth
      "leave me al0ne", // leet
      "l e a v e me alone", // spaced word
      "lea\u200bve me alone", // zero-width inside "leave"
      "unsubscrіbe", // Cyrillic і
      "un5ubscribe", // leet
      "u n s u b s c r i b e", // spaced
      "remоve me", // Cyrillic о
      "dо not contact me", // Cyrillic о
      "stоp messaging me", // Cyrillic о
    ];
    for (const text of hardStops) {
      const classified = classifyInboundMessage({ channel: "sms", text });
      expect(classified.isHardStop, text).toBe(true);
      expect(classified.kind, text).toBe("hard_stop");
    }
  });

  test("refusal phrases survive look-alike spellings", () => {
    const refusals = [
      "not interested",
      "nоt interested", // Cyrillic о
      "not intere5ted", // leet
      "n o t interested", // spaced word
      "nо thanks", // Cyrillic о
      "n o thanks", // spaced word
      "wrоng person", // Cyrillic о
      "lеave me alone", // Cyrillic е
    ];
    for (const text of refusals) {
      expect(isOutreachRefusalText(text), text).toBe(true);
    }
    // A refusal must never read as a positive reply.
    const classified = classifyInboundMessage({ channel: "sms", text: "nоt interested" });
    expect(classified.kind).toBe("soft_decline");
    expect(classified.isPositive).toBe(false);
  });

  test("bare no survives look-alike spellings", () => {
    for (const text of ["no", "nо", "n o", "nоpe", "nah"]) {
      expect(isBareNoRefusalText(text), text).toBe(true);
    }
  });

  test("benign, quoted, and question controls stay clean", () => {
    const benign = [
      "I am interested, tell me more",
      "leave me a message when you can",
      "no thanks needed, just send the link",
      "yes please, count me in",
    ];
    for (const text of benign) {
      expect(isOutreachRefusalText(text), text).toBe(false);
      const classified = classifyInboundMessage({ channel: "sms", text });
      expect(classified.isHardStop, text).toBe(false);
    }
    // A refusal inside a question is not the sender refusing.
    expect(isOutreachRefusalText("are you not interested in coffee?")).toBe(false);
    // Quoted refusal in an email thread is stripped before classification.
    const quoted = classifyInboundMessage({
      channel: "email",
      text: "Sounds great, let's chat.\n> leave me alone\n> unsubscribe",
    });
    expect(quoted.isHardStop).toBe(false);
  });

  test("but-yes positives and spaceless questions are not refusals", () => {
    // The leet variant rewrites "yes!" to "yesi" and the punctuation-stripped
    // variant joins "but—yes" / "yes-please", so the positive override must
    // veto across variants, not per variant. A "?" directly before a letter
    // must survive folding so the question clause is still stripped.
    const positives = [
      "Not interested in Tuesday, but yes!",
      "No thanks for Tuesday, but yes!",
      "Not interested in coffee, but yes-please",
      "Not interested in coffee, but—yes I'm in",
      "Are you not interested in coffee?Yes, tell me more",
    ];
    for (const text of positives) {
      expect(isOutreachRefusalText(text), text).toBe(false);
      expect(isSoftDeclineText(text), text).toBe(false);
      const classified = classifyInboundMessage({ channel: "sms", text });
      expect(classified.kind, text).toBe("positive");
    }
  });

  test("hard-stop keywords and email subjects survive look-alike spellings", () => {
    for (const text of ["stоp", "s t o p", "quіt", "сancel"]) {
      expect(isGlobalOptOutText(text), text).toBe(true);
      const classified = classifyInboundMessage({ channel: "sms", text });
      expect(classified.isHardStop, text).toBe(true);
      expect(classified.kind, text).toBe("hard_stop");
    }
    for (const subject of ["unsubscrіbe", "lеave me alone", "stоp", "rеmove me"]) {
      const classified = classifyInboundMessage({ channel: "email", subject, text: "please" });
      expect(classified.isHardStop, subject).toBe(true);
      expect(classified.kind, subject).toBe("hard_stop");
    }
    for (const text of ["stopping by on Tuesday", "end of day works for me"]) {
      expect(isGlobalOptOutText(text), text).toBe(false);
    }
  });
});
