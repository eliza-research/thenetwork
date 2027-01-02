import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("asking how to delete my data", () => {
  it("reaches the support answer, like asking how to export it", () => {
    expect(memberQuestion("how can I delete my data?")?.kind).toBe("support");
    expect(memberQuestion("how do I delete my account?")?.kind).toBe("support");
    expect(memberQuestion("can I delete my data?")?.kind).toBe("support");
    expect(memberQuestion("can I delete my account?")?.kind).toBe("support");
  });

  it("keeps the existing support and non-support readings", () => {
    expect(memberQuestion("how can I export my data?")?.kind).toBe("support");
    expect(memberQuestion("can I get a copy of my data?")?.kind).toBe("support");
    expect(memberQuestion("how can I delete a match?")).toBeUndefined();
    expect(memberQuestion("delete my account")).toBeUndefined();
  });
});
