import { describe, expect, it } from "vitest";
import { extractMemberDealbreakers } from "../service/member-command.ts";

describe("saying I don't have any dealbreakers", () => {
  it("saves no boundary, like saying none", () => {
    expect(extractMemberDealbreakers("my dealbreakers: I don't have any")).toEqual([]);
    expect(extractMemberDealbreakers("dealbreakers: I have none")).toEqual([]);
    expect(extractMemberDealbreakers("dealbreakers: I don't have any dealbreakers")).toEqual([]);
    expect(extractMemberDealbreakers("dealbreakers: I have no dealbreakers")).toEqual([]);
  });

  it("keeps real lists and the existing none reading", () => {
    expect(extractMemberDealbreakers("dealbreakers: none")).toEqual([]);
    expect(extractMemberDealbreakers("dealbreakers: smokers")).toEqual(["smokers"]);
    expect(extractMemberDealbreakers("dealbreakers: no smokers")).toEqual(["no smokers"]);
    expect(
      extractMemberDealbreakers("dealbreakers: I don't have any patience for smokers"),
    ).toEqual(["I don't have any patience for smokers"]);
  });
});
