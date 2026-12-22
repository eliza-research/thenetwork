import { describe, expect, it } from "vitest";
import { reliabilityDisputeCommand } from "../service/member-command.ts";

describe("reliability dispute nouns", () => {
  it("reads appeal and dispute with the same nouns", () => {
    expect(reliabilityDisputeCommand("appeal my reliability")).toEqual({ kind: "dispute" });
    expect(reliabilityDisputeCommand("dispute my cool-off")).toEqual({ kind: "dispute" });
    expect(reliabilityDisputeCommand("dispute my reliability")).toEqual({ kind: "dispute" });
    expect(reliabilityDisputeCommand("appeal my cool-off")).toEqual({ kind: "dispute" });
  });

  it("keeps a bare verb unread", () => {
    expect(reliabilityDisputeCommand("appeal")).toBeUndefined();
    expect(reliabilityDisputeCommand("dispute")).toBeUndefined();
  });
});
