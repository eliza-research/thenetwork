import { describe, expect, test } from "vitest";
import { extractMemberDealbreakers } from "../service/member-command.ts";

describe("extractMemberDealbreakers sentence and positive-clause boundaries", () => {
  test("stops at sentence boundaries so following sentences are not saved as dealbreakers", () => {
    expect(
      extractMemberDealbreakers("My dealbreakers: smoking and flakes. I love hiking and jazz!"),
    ).toEqual(["smoking", "flakes"]);

    expect(
      extractMemberDealbreakers("Don't match me with smokers. I'm looking for hikers!"),
    ).toEqual(["smokers"]);

    expect(
      extractMemberDealbreakers("Hard no on loud clubs! I prefer quiet cafes and walks."),
    ).toEqual(["loud clubs"]);
  });

  test("stops before positive restart clauses introduced by 'and I / we'", () => {
    expect(
      extractMemberDealbreakers("My dealbreakers: smoking, and I'm into hiking"),
    ).toEqual(["smoking"]);

    expect(
      extractMemberDealbreakers("My dealbreakers: smoking, and I love jazz"),
    ).toEqual(["smoking"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: loud clubs and flakes, and we prefer quiet dinners"),
    ).toEqual(["loud clubs", "flakes"]);
  });

  test("does not truncate on abbreviations or decimals", () => {
    expect(
      extractMemberDealbreakers("Dealbreakers: e.g. smoking, flakes"),
    ).toEqual(["e.g. smoking", "flakes"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: i.e. smokers, loud clubs. I love hiking!"),
    ).toEqual(["i.e. smokers", "loud clubs"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: loud clubs, etc. and flakes"),
    ).toEqual(["loud clubs", "etc", "flakes"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: smoking, loud clubs, etc. I love hiking"),
    ).toEqual(["smoking", "loud clubs", "etc"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: under 2.5 hours commute, smoking"),
    ).toEqual(["under 2.5 hours commute", "smoking"]);

    expect(
      extractMemberDealbreakers("Dealbreakers: smoking vs. vaping, flakes"),
    ).toEqual(["smoking vs. vaping", "flakes"]);
  });

  test("preserves newline-separated lists while stopping at newline positive clauses", () => {
    expect(
      extractMemberDealbreakers("My dealbreakers: smoking\nloud clubs\nflakes"),
    ).toEqual(["smoking", "loud clubs", "flakes"]);

    expect(
      extractMemberDealbreakers("My dealbreakers:\nsmoking\nflakes"),
    ).toEqual(["smoking", "flakes"]);

    expect(
      extractMemberDealbreakers("My dealbreakers:\n- smoking\n- loud clubs\n- flakes"),
    ).toEqual(["smoking", "loud clubs", "flakes"]);

    expect(
      extractMemberDealbreakers("My dealbreakers:\n- smoking\n- flakes\nI love hiking and jazz"),
    ).toEqual(["smoking", "flakes"]);

    expect(
      extractMemberDealbreakers("My dealbreakers: smoking\nflakes\nI'm into jazz"),
    ).toEqual(["smoking", "flakes"]);
  });

  test("preserves multi-item dealbreaker lists and existing contrast handling", () => {
    expect(extractMemberDealbreakers("Dealbreakers: smokers, but I love dogs")).toEqual(["smokers"]);
    expect(extractMemberDealbreakers("Dealbreakers: no smokers, loud clubs, small talk")).toEqual([
      "no smokers",
      "loud clubs",
      "small talk",
    ]);
    expect(extractMemberDealbreakers("Dealbreakers: none, smokers are fine")).toEqual([]);
  });
});
