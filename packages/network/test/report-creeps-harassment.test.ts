import { describe, expect, it } from "vitest";
import { checkInReport, reportKindOf } from "../src/reports.ts";

describe("creeps idioms as a harassment report", () => {
  it("reads gave me the creeps and creeped/creeps me out as harassment like creepy", () => {
    expect(reportKindOf("He gave me the creeps.")).toBe("harassment");
    expect(reportKindOf("He gives me the creeps.")).toBe("harassment");
    expect(reportKindOf("He gave us the creeps.")).toBe("harassment");
    expect(reportKindOf("He creeped me out.")).toBe("harassment");
    expect(reportKindOf("He creeps me out.")).toBe("harassment");
    expect(reportKindOf("She creeped us out.")).toBe("harassment");
    expect(checkInReport("He gave me the creeps.")).toBe("harassment");
    expect(checkInReport("He creeped me out.")).toBe("harassment");
  });

  it("keeps creep/creepy forms as they were", () => {
    expect(reportKindOf("He's a creep.")).toBe("harassment");
    expect(reportKindOf("He is creepy.")).toBe("harassment");
    expect(reportKindOf("He was creepy and rude.")).toBe("harassment");
  });

  it("does not read negated creeps idioms or non-person creep verbs as harassment", () => {
    expect(reportKindOf("He didn't give me the creeps.")).toBe("other");
    expect(reportKindOf("He never creeped me out.")).toBe("other");
    expect(reportKindOf("The fog creeped in.")).toBe("other");
    expect(reportKindOf("He creeps around the house at night.")).toBe("other");
    expect(checkInReport("He didn't give me the creeps.")).toBe(undefined);
  });
});
