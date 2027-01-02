import { describe, expect, it } from "vitest";
import { reliabilityDisputeCommand } from "../service/member-command.ts";

describe("do i have any strikes", () => {
  it("reads as the reliability status question", () => {
    expect(reliabilityDisputeCommand("do i have any strikes?")).toEqual({ kind: "status" });
    expect(reliabilityDisputeCommand("what's my reliability status")).toEqual({ kind: "status" });
    expect(reliabilityDisputeCommand("what is my reliability status?")).toEqual({ kind: "status" });
  });
  it("keeps existing and unrelated readings", () => {
    expect(reliabilityDisputeCommand("how many strikes do i have")).toEqual({ kind: "status" });
    expect(reliabilityDisputeCommand("do i have any matches")).toBeUndefined();
    expect(reliabilityDisputeCommand("what is my reliability score")).toBeUndefined();
  });
});
