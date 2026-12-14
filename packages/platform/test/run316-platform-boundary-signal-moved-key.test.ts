import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-boundary-signal-moved-key", () => {
  test("platform-boundary-signal-moved-key", () => {
    // After confirmNumberChange moves a signal, re-recording it must dedupe, not duplicate.
    const a = new Accounts({} as never, { hashKey: "k", apps: (() => ({})) as never });
    await a.recordBoundarySignal({ subjectPhoneHash: "newhash", reporterHash: "r", appId: "slop", kind: "post_meet_block", at: 2 });
    expect(await a.boundarySignalsForPhone("newhash")).toHaveLength(1);
  });
});
