import { describe, expect, test } from "vitest";
import { Accounts } from "../src/accounts.ts";
describe("Accounts safety record trimming", () => {
  test("padded quarantine, boundary and reliability ids resolve under the clean id", async () => {
    const accounts = new Accounts({} as never, { hashKey: "test-hash-key", apps: () => undefined } as never);
    await accounts.recordSafetyQuarantine(" p1 ", "review", "ntwrk" as never, null, 1000);
    expect((await accounts.activeSafetyQuarantine("p1"))?.personId).toBe("p1");
    expect(await accounts.hasActiveSafetyHoldOrQuarantine(" p1 ")).toBe(true);
    await accounts.clearSafetyQuarantine(" p1 ", 2000);
    expect(await accounts.activeSafetyQuarantine("p1")).toBeUndefined();
    await accounts.recordBoundarySignal({ subjectPersonId: " p1 ", subjectPhoneHash: " hash1 ", reporterHash: " hash2 ", appId: "ntwrk", kind: "post_meet_block", at: 1000 } as never);
    const signals = await accounts.boundarySignalsForPhone("hash1");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.subjectPersonId).toBe("p1");
    await accounts.upsertMemberReliability({ personId: " p1 ", phoneHash: " hash1 ", strikes: 1, at: 1000 } as never);
    expect((await accounts.getMemberReliability("p1"))?.phoneHash).toBe("hash1");
  });
});
