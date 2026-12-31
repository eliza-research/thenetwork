// spec/matchingBudgets.md, "Story: Respect a member's participation limits"
// spec/matchingBudgets.md, "Story: Wait after a decline or negative feedback"
import { DAY } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import {
  budgetReached,
  inCooldown,
  lawBudgetHeld,
  lawCategoryCooldownHeld,
  lawCooldownEndsAtWindow,
  lawPairCooldownHeld,
  pairInteractionCooling,
} from "../../core/src/generated/matchingBudgets.ts";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { memberReason, pairReason } from "../src/filters.ts";
import { networkPack } from "../src/packs/network/index.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";

describe("matchingBudgets participation limits", () => {
  test("budgetReached includes reserved use and blocks interruption, contribution, and category quotas", () => {
    expect(budgetReached(1, 0, 2)).toBe(false);
    expect(budgetReached(1, 1, 2)).toBe(true);
    expect(budgetReached(2, 0, 2)).toBe(true);
    for (const used of [0, 1, 2, 3]) {
      for (const extra of [0, 1, 2]) {
        for (const limit of [0, 1, 2, 3]) {
          expect(lawBudgetHeld(used, extra, limit)).toBe(true);
        }
      }
    }

    const input = emptyInput();
    input.members.push(baseMember("a", { state: "normal" }), baseMember("b", { state: "normal" }), baseMember("c", { state: "normal" }));
    const emptyComponents = {
      fit: 0.8, mutualBenefit: 0.8, warmPath: 0, novelty: 1, timingFit: 1,
      activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 1,
    };
    // Normal budget limit is 2 in 7d; record 2 recent proactive proposals for "a" (one as host contributor)
    input.recentProposals.push({
      id: "p1",
      kind: "intro",
      category: "social",
      participants: ["a", "c"],
      alternates: [],
      objective: "Coffee",
      city: "nyc",
      score: 0.8,
      components: emptyComponents,
      exploration: false,
      explanations: {},
      generator: "interest_cluster",
      roles: { a: "peer", c: "peer" },
      createdAt: input.now - DAY,
    });
    input.recentProposals.push({
      id: "p2",
      kind: "group",
      category: "social",
      participants: ["a", "c"],
      alternates: [],
      objective: "Board games",
      city: "nyc",
      score: 0.8,
      components: emptyComponents,
      exploration: false,
      explanations: {},
      generator: "interest_cluster",
      roles: { a: "host", c: "guest" },
      createdAt: input.now - 2 * DAY,
    });
    input.categoryQuotas = { b: { social: 1 } };
    input.recentProposals.push({
      id: "p3",
      kind: "intro",
      category: "social",
      participants: ["b", "c"],
      alternates: [],
      objective: "Coffee",
      city: "nyc",
      score: 0.8,
      components: emptyComponents,
      exploration: false,
      explanations: {},
      generator: "interest_cluster",
      roles: { b: "peer", c: "peer" },
      createdAt: input.now - 3 * DAY,
    });

    const cfg = resolveConfig({ seed: 1, contribution: { limit: 2, periodDays: 7 } });
    const w = new World(input, cfg, localEmbed, networkPack);

    // "a" has 2 recent proactive proposals already -> interruption_budget reached
    expect(memberReason(w, "a", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("interruption_budget");

    // With 1 recent proactive proposal, extraProactive: 1 pushes "b" (normal limit 2) over interruption_budget
    expect(memberReason(w, "b", { category: "professional", role: "peer", format: "one_to_one", timeSensitive: false, extraProactive: 0 })).toBeNull();
    expect(memberReason(w, "b", { category: "professional", role: "peer", format: "one_to_one", timeSensitive: false, extraProactive: 1 })).toBe("interruption_budget");

    // Category quota blocks "b" on "social" (1 used, quota 1)
    expect(memberReason(w, "b", { category: "social", role: "peer", format: "one_to_one", timeSensitive: false })).toBe("category_quota");

    // Contribution budget blocks "b" as host when extraContribution reaches limit
    expect(memberReason(w, "b", { category: "professional", role: "host", format: "small_group", timeSensitive: false, extraContribution: 2 })).toBe("contribution_budget");
  });
});

describe("matchingBudgets cooldowns after decline, expiry, cancellation, or negative feedback", () => {
  test("inCooldown and pairInteractionCooling block inside the window and clear at the window boundary", () => {
    const now = 100 * DAY;
    const win = 14 * DAY;

    expect(inCooldown(now, false, now - DAY, win)).toBe(false);
    expect(inCooldown(now, true, now - win + 1, win)).toBe(true);
    expect(inCooldown(now, true, now - win, win)).toBe(false);
    expect(lawCategoryCooldownHeld(now, true, now - DAY, win)).toBe(true);
    expect(lawCooldownEndsAtWindow(now, now - win, win)).toBe(true);

    for (const disp of ["declined", "expired", "cancelled"] as const) {
      expect(pairInteractionCooling(disp, now, now - win + 1, win)).toBe(true);
      expect(pairInteractionCooling(disp, now, now - win, win)).toBe(false);
    }
    expect(pairInteractionCooling("completed", now, now - DAY, win)).toBe(false);
    expect(lawPairCooldownHeld(now, now - DAY, win)).toBe(true);

    // Production filters.ts integration for category decline, negative feedback, and pair cooldown
    const cfg = resolveConfig({ seed: 1 });
    const catWin = cfg.cooldowns.categoryDeclineDays * DAY;
    const negWin = cfg.cooldowns.negativeFeedbackDays * DAY;
    const pairWin = cfg.cooldowns.pairDeclinedDays * DAY;

    const makeWorld = (atOffset: number, kind: "decline" | "neg" | "pair_expired" | "pair_cancelled" | "pair_completed") => {
      const input = emptyInput();
      input.members.push(baseMember("a"), baseMember("b"));
      if (kind === "decline") {
        input.interactions = [{ id: "i1", kind: "intro", category: "social", participants: ["a", "b"], at: input.now - atOffset, outcome: "declined", declinedBy: ["a"], declinedAt: { a: input.now - atOffset } }];
      } else if (kind === "neg") {
        input.feedback = [{ id: "f1", from: "a", about: "b", opportunityId: "o1", at: input.now - atOffset, sentiment: "negative", wouldMeetAgain: false }];
      } else if (kind === "pair_expired") {
        input.interactions = [{ id: "i2", kind: "intro", category: "social", participants: ["a", "b"], at: input.now - atOffset, outcome: "expired", noResponse: ["a"] }];
      } else if (kind === "pair_cancelled") {
        input.interactions = [{ id: "i3", kind: "intro", category: "social", participants: ["a", "b"], at: input.now - atOffset, outcome: "cancelled" }];
      } else {
        input.interactions = [{ id: "i4", kind: "intro", category: "social", participants: ["a", "b"], at: input.now - atOffset, outcome: "completed" }];
      }
      return new World(input, cfg, localEmbed, networkPack);
    };

    const check = { category: "social", role: "peer", format: "one_to_one", timeSensitive: false } as const;
    // Category decline cooldown active inside window, gone at boundary
    expect(memberReason(makeWorld(catWin - 1, "decline"), "a", check)).toBe("category_cooldown");
    expect(memberReason(makeWorld(catWin, "decline"), "a", check)).toBeNull();

    // Negative feedback cooldown active inside window, gone at boundary
    expect(pairReason(makeWorld(negWin - 1, "neg"), "a", "b", "social")).toBe("negative_feedback_cooldown");
    expect(pairReason(makeWorld(negWin, "neg"), "a", "b", "social")).toBeNull();

    // Pair cooldown active for declined, expired, cancelled; never for completed
    expect(pairReason(makeWorld(pairWin - 1, "pair_expired"), "a", "b", "social")).toBe("pair_cooldown");
    expect(pairReason(makeWorld(pairWin, "pair_expired"), "a", "b", "social")).toBeNull();
    expect(pairReason(makeWorld(pairWin - 1, "pair_cancelled"), "a", "b", "social")).toBe("pair_cooldown");
    expect(pairReason(makeWorld(DAY, "pair_completed"), "a", "b", "social")).toBeNull();
  });
});

describe("matchingBudgets cooldown timestamps", () => {
  test("a non-finite feedback or decline time does not erase a live cooldown", () => {
    const cfg = resolveConfig({ seed: 1 });
    const check = { category: "social", role: "peer", format: "one_to_one", timeSensitive: false } as const;

    // One valid negative feedback inside the window, plus a corrupt-timestamp one for the
    // same pair: Math.max(valid, NaN) is NaN, which used to clear the pair's cooldown.
    const negInput = emptyInput();
    negInput.members.push(baseMember("a"), baseMember("b"));
    negInput.feedback = [
      { id: "f1", from: "a", about: "b", opportunityId: "o1", at: negInput.now - DAY, sentiment: "negative", wouldMeetAgain: false },
      { id: "f2", from: "b", about: "a", opportunityId: "o2", at: Number.NaN, sentiment: "negative", wouldMeetAgain: false },
    ];
    const negWorld = new World(negInput, cfg, localEmbed, networkPack);
    expect(pairReason(negWorld, "a", "b", "social")).toBe("negative_feedback_cooldown");

    // Same poisoning through the category-decline map: a valid decline plus a later
    // decline record whose timestamp is not finite.
    const declineInput = emptyInput();
    declineInput.members.push(baseMember("a"), baseMember("b"));
    declineInput.interactions = [
      { id: "i1", kind: "intro", category: "social", participants: ["a", "b"], at: declineInput.now - DAY, outcome: "declined", declinedBy: ["a"], declinedAt: { a: declineInput.now - DAY } },
      { id: "i2", kind: "intro", category: "social", participants: ["a", "b"], at: Number.NaN, outcome: "declined", declinedBy: ["a"], declinedAt: { a: Number.NaN } },
    ];
    const declineWorld = new World(declineInput, cfg, localEmbed, networkPack);
    expect(memberReason(declineWorld, "a", check)).toBe("category_cooldown");
  });
});
