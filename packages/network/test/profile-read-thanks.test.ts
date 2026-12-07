import { describe, expect, test } from "vitest";
import { profileReadRequest } from "../service/profile-read.ts";

// spec/savedProfileRead.md, "Only explicit read requests enter the read path":
// a trailing courtesy word is removed before the read, so the same courtesy
// at the head of the request is still that explicit read.
describe("profile read request with a thanks head", () => {
  test("a thanks-headed request still reads the member's own profile", () => {
    for (const text of [
      "thanks, show my profile",
      "thx, show my profile",
      "ty, show my profile",
      "thank you, show my profile",
      "thanks show my profile",
      "thanks so much, check my profile",
      "thank you very much, let me see my profile",
      "thanks a lot, what's on my profile",
    ]) {
      expect(profileReadRequest(text)?.decision.intent, text).toBe("OwnRead");
    }
    expect(profileReadRequest("thanks, show my Friends profile")?.decision.intent).toBe("NamedRead");
    expect(profileReadRequest("thanks, show his profile")?.decision.intent).toBe("OtherProfile");
  });

  test("a quote, refusal or change ask stays an ordinary turn", () => {
    for (const text of [
      "she said thanks, show my profile",
      "no thanks, show my profile",
      "thanks for showing my profile",
      "thanks, show my profile and change my job",
      "thanks, but show my profile",
    ]) {
      expect(profileReadRequest(text), text).toBeUndefined();
    }
  });
});
