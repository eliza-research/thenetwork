import { describe, expect, it } from "bun:test";
import { inviteVouchEvidence } from "../src/invitation";

describe("inviteVouchEvidence", () => {
  it("does not read 'somewhat over two years' as knowing someone somewhat", () => {
    const evidence = inviteVouchEvidence(
      "I know her well and have known her somewhat over two years.",
    );
    expect(evidence.durationMonths).toBe(24);
    expect(evidence.depth).toBe("well");
  });

  it("still reads a bare 'somewhat' as the depth", () => {
    const evidence = inviteVouchEvidence("I know her somewhat.");
    expect(evidence.depth).toBe("somewhat");
  });
});
