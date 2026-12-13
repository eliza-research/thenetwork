import { describe, expect, test } from "vitest";
import { detectKeyword, optOutPhrase } from "../src/consent.ts";

describe("gateway reads a remove-me-from-outreach request as a STOP", () => {
  test("outreach phrasings opt out of everything", () => {
    for (const text of [
      "STOP please remove me from all outreach",
      "please remove me from all outreach",
      "remove me from all outreach",
      "remove me from outreach",
      "take me off all outreach",
      "remove me from your outreach",
      "take me off your outreach list",
      "please remove me from all outreach messages",
      "remove me from messages",
      "take me off contacts",
    ]) {
      expect(optOutPhrase(text), text).toBe(true);
      expect(detectKeyword(text), text).toBe("stop");
    }
  });

  test("the old remove-me phrasings still stop, and near-misses still do not", () => {
    for (const text of [
      "STOP please remove me from all messages",
      "please remove me from all texts",
      "remove me from your list",
    ]) {
      expect(detectKeyword(text), text).toBe("stop");
    }
    for (const text of [
      "can you stop by at 7",
      "how do I stop getting outreach?",
      "stop outreach for the weekend",
    ]) {
      expect(optOutPhrase(text), text).toBe(false);
      expect(detectKeyword(text), text).toBeUndefined();
    }
  });
});
