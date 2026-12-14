import { describe, expect, test } from "vitest";
import { Accounts, consentMatches, homeCityOf, isVoipLineType, joinProfileText, parseHome, parseJoin, publicMembership } from "../src/accounts.ts";

describe("platform-boundary-signal-key-separator", () => {
  test("platform-boundary-signal-key-separator", () => {
    const a = new Accounts({} as never, { hashKey: "k", apps: (() => ({})) as never });
    await a.recordBoundarySignal({ subjectPhoneHash: "a|b", reporterHash: "c", appId: "slop", kind: "post_meet_block", at: 1 });
    await a.recordBoundarySignal({ subjectPhoneHash: "a", reporterHash: "b|c", appId: "slop", kind: "post_meet_block", at: 2 });
    expect(await a.boundarySignalsForPhone("a|b")).toHaveLength(1);
    expect(await a.boundarySignalsForPhone("a")).toHaveLength(1);
  });
});
