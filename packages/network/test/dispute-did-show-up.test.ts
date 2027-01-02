import { describe, expect, it } from "vitest";
import { reliabilityDisputeCommand } from "../service/member-command.ts";

describe("i did show up", () => {
  it("reads as the no-show dispute, like i showed up", () => {
    expect(reliabilityDisputeCommand("i did show up")).toEqual({ kind: "dispute" });
    expect(reliabilityDisputeCommand("I did attend!")).toEqual({ kind: "dispute" });
  });
  it("keeps existing and negated readings", () => {
    expect(reliabilityDisputeCommand("i showed up")).toEqual({ kind: "dispute" });
    expect(reliabilityDisputeCommand("i did not show up")).toBeUndefined();
    expect(reliabilityDisputeCommand("i did not attend")).toBeUndefined();
  });
});
