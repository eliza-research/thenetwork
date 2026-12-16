import { describe, expect, it } from "vitest";
import { formatAnchorOrQuorumCancel } from "../src/smsCopy.ts";

describe("formatAnchorOrQuorumCancel whitespace opts", () => {
  it("omits whitespace-only activity/when/venue", () => {
    const text = formatAnchorOrQuorumCancel("co_anchor_promoted", { activity: " ", when: " ", venue: " " });
    expect(text).toContain("this meetup is still on");
    expect(text).not.toContain(" at is");
  });
  it("keeps real activity/when/venue", () => {
    const text = formatAnchorOrQuorumCancel("co_anchor_promoted", { activity: "chess", when: "Friday", venue: "Cafe" });
    expect(text).toContain("chess Friday at Cafe is still on");
  });
});
