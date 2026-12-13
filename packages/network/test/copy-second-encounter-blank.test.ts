import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";

describe("second encounter copy blank names", () => {
  test("blank names fall back, real names are kept", () => {
    expect(copy.secondEncounter(" ")).toContain("You both said you'd meet again.");
    expect(copy.secondEncounter("Maya")).toContain("You and Maya both said you'd meet again.");
    expect(copy.inviteeJoined(" ")).toContain("Your friend just joined.");
    expect(copy.feedbackAsk(" ")).toContain("How did it go with them");
  });
});
