import { describe, expect, it } from "bun:test";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence", () => {
  it("does not read 'not acquaintances' as knowing someone somewhat", () => {
    const evidence = inviteVouchEvidence(
      "We are not acquaintances. I know her well and have known her for two years.",
    );
    expect(evidence?.durationMonths).toBe(24);
    expect(evidence?.depth).toBe("well");
  });

  it("still reads bare 'acquaintances' as knowing someone somewhat", () => {
    const evidence = inviteVouchEvidence(
      "We are acquaintances. I have known her for two years.",
    );
    expect(evidence?.depth).toBe("somewhat");
  });

  it("does not read 'never met once' as having met once", () => {
    const evidence = inviteVouchEvidence(
      "I know her well and have known her for two years, but we have never met once.",
    );
    expect(evidence?.durationMonths).toBe(24);
    expect(evidence?.depth).toBe("well");
  });

  it("still reads 'met once' as having met once", () => {
    const evidence = inviteVouchEvidence(
      "I have known her for two years and we met once.",
    );
    expect(evidence?.depth).toBe("met_once");
  });
});
