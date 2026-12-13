import { describe, expect, test } from "vitest";
import { matchSocialObjection, renderSocialPlaybookReply } from "../src/constants.ts";

// Social objection reading must fold Unicode look-alikes the same way the
// leak guard does. Before the fold, "nоt interested" (Cyrillic о) read as
// ready_to_join because only "interested" matched, so the reply was not
// suppressed and outreach continued to someone who had refused.
describe("social objection unicode fold", () => {
  test("refusals survive look-alike spellings and suppress", () => {
    const refusals = [
      "not interested",
      "nоt interested", // Cyrillic о
      "ｎｏｔ interested", // fullwidth not
      "not intere5ted", // leet
      "n o t interested", // spaced word
      "remоve me", // Cyrillic о
      "remove m e", // spaced word
      "dоn't contact me", // Cyrillic о
      "d0n't c0ntact me", // leet
      "unsubscrіbe", // Cyrillic і
      "lеave me alone", // Cyrillic е
      "no th4nks", // leet
      "wrоng person", // Cyrillic о
      "stоp", // Cyrillic о, standalone STOP via parseOptOut
      "s t o p", // spaced standalone STOP
      "st0p", // leet standalone STOP
      "please stоp", // Cyrillic о with courtesy word
    ];
    for (const text of refusals) {
      expect(matchSocialObjection(text), text).toBe("opt_out_stop");
      expect(renderSocialPlaybookReply("chadwick", "linkedin", text).shouldSuppress, text).toBe(
        true,
      );
    }
  });

  test("objections survive look-alike spellings", () => {
    expect(matchSocialObjection("are you a bоt?")).toBe("are_you_ai");
    expect(matchSocialObjection("is this spаm")).toBe("is_this_spam_or_scam");
    expect(matchSocialObjection("where did you gеt my number")).toBe("privacy_data");
    expect(matchSocialObjection("what is the c0st")).toBe("is_it_free");
    expect(matchSocialObjection("count mе in")).toBe("ready_to_join");
    expect(matchSocialObjection("ｓｌｏｐ")).toBe("ready_to_join");
    expect(matchSocialObjection("hоw does this work")).toBe("how_does_it_work");
  });

  test("benign, veto, and question controls stay clean", () => {
    const notOptOut = [
      "No thanks needed, I'd love to join",
      "no th4nks needed, send the link",
      "I'm not interested in dating, but friends yes",
      "nоt interested in dating, but friends yes",
      "Am I the wrong person to ask?",
      "Am I the wrоng person to ask?",
      "Saturday works for me",
      "no problem at all",
      "I am interested, tell me more",
      "don't stop believing",
      "stop by Saturday?",
      "nonstop fun, send the link",
    ];
    for (const text of notOptOut) {
      expect(matchSocialObjection(text), text).not.toBe("opt_out_stop");
      expect(renderSocialPlaybookReply("chadwick", "linkedin", text).shouldSuppress, text).toBe(
        false,
      );
    }
    expect(matchSocialObjection("Saturday works for me")).toBeNull();
    expect(matchSocialObjection("no problem at all")).toBeNull();
  });
});
