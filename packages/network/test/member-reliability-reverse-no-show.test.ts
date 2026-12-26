import { DAY } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { ConsentNetwork } from "../src/index.ts";
import { recordReliabilityChange, reliabilityRecoveryInfo } from "../src/member-reliability.ts";
import { Mini } from "./mini.ts";

describe("reversing a no-show preserves non-no-show strikes and matches persisted state", () => {
  const T0 = Date.UTC(2026, 9, 1, 12);
  const T1 = T0 + DAY;

  test("reverse_confirmed_no_show leaves late-cancel strikes untouched when there are no no-shows", () => {
    const oneLateCancel = {
      noShows: 0,
      lateCancels4h: 1,
      strikes: 2,
      completedSinceLastNoShow: 0,
      lastStrikeAt: T0,
    };
    expect(recordReliabilityChange(oneLateCancel, "reverse_confirmed_no_show", T1)).toBe(oneLateCancel);

    const twoLateCancels = {
      noShows: 0,
      lateCancels4h: 2,
      strikes: 4,
      completedSinceLastNoShow: 0,
      lastStrikeAt: T0,
    };
    expect(recordReliabilityChange(twoLateCancels, "reverse_confirmed_no_show", T1)).toBe(twoLateCancels);
  });

  test("reverse_provisional_no_show never subtracts non-no-show strikes", () => {
    const evidence = {
      noShows: 0,
      lateCancels4h: 1,
      strikes: 2,
      provisionalNoShow: true,
      completedSinceLastNoShow: 0,
      lastStrikeAt: T0,
    };
    const reversed = recordReliabilityChange(evidence, "reverse_provisional_no_show", T1);
    expect(reversed.strikes).toBe(2);
    expect(reversed.provisionalNoShow).toBe(false);
    expect(reversed.lateCancels4h).toBe(1);
  });

  test("clearReliability(reverse_no_show) is a no-op when only non-no-show strikes exist", async () => {
    const world = new Mini([{ id: "a", name: "Ana Diaz", age: 30 }]);
    await world.onboard("a");
    const state = world.net.exportState();
    const member = state.members.find(x => x.id === "a")!;
    member.noShows = 0;
    member.lateCancels4h = 1;
    member.strikes = 2;
    member.lastStrikeAt = T0;
    world.net.importState(state);
    const sentBefore = world.sent.length;
    const logsBefore = world.logs.length;

    const result = world.net.clearReliability("a", {
      mode: "reverse_no_show",
      actor: "staff",
      note: "dispute check",
    });

    const afterMember = world.net.exportState().members.find(x => x.id === "a")!;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(afterMember.strikes).toBe(2);
    expect(afterMember.lateCancels4h).toBe(1);
    expect(afterMember.lastStrikeAt).toBe(T0);
    expect(result.before.rawStrikes).toBe(2);
    expect(result.after.rawStrikes).toBe(2);
    expect(result.after.lastStrikeAt).toBe(T0);
    expect(world.sent.length).toBe(sentBefore);
    expect(world.logs.length).toBe(logsBefore);
  });

  test("clearReliability(reverse_no_show) matches recordReliabilityChange for confirmed plus provisional strikes", async () => {
    const world = new Mini([{ id: "b", name: "Ben Ito", age: 30 }]);
    await world.onboard("b");
    const state = world.net.exportState();
    const member = state.members.find(x => x.id === "b")!;
    member.noShows = 1;
    member.provisionalNoShow = true;
    member.strikes = 5;
    member.lastStrikeAt = T0;
    world.net.importState(state);

    const dbBefore = {
      noShows: 0,
      completedSinceLastNoShow: 0,
      strikes: 5,
      provisionalNoShow: true,
      lastStrikeAt: T0,
    };
    const dbAfter = recordReliabilityChange(dbBefore, "reverse_confirmed_no_show", T1);
    const result = world.net.clearReliability("b", {
      mode: "reverse_no_show",
      actor: "staff",
      note: "dispute check",
    });

    const afterMember = world.net.exportState().members.find(x => x.id === "b")!;
    expect(result.ok).toBe(true);
    expect(afterMember.noShows).toBe(0);
    expect(afterMember.provisionalNoShow).toBe(false);
    expect(afterMember.strikes).toBe(2);
    expect(dbAfter.strikes).toBe(2);
    expect(afterMember.lastStrikeAt).toBe(T0);
  });

  test("clearReliability(reverse_no_show) matches recordReliabilityChange on post-restart stored strikes", async () => {
    const world = new Mini([{ id: "c", name: "Cal Lee", age: 30 }]);
    await world.onboard("c");
    const state = world.net.exportState();
    const member = state.members.find(x => x.id === "c")!;
    member.noShows = 0;
    member.strikes = undefined;
    member.lastStrikeAt = undefined;

    const baseCtx = world.ctx();
    const net = new ConsentNetwork({ seed: 1, maxNewPerDay: 0, engine: { cities: ["nyc"] } });
    net.init({
      ...baseCtx,
      snapshot: () => ({
        ...baseCtx.snapshot(),
        reliability: {
          c: { noShows: 0, completedSinceLastNoShow: 0, strikes: 5, lastStrikeAt: T0 },
        },
      }),
    });
    net.importState(state);

    const dbAfter = recordReliabilityChange(
      { noShows: 0, completedSinceLastNoShow: 0, strikes: 5, lastStrikeAt: T0 },
      "reverse_confirmed_no_show",
      T1,
    );
    const result = net.clearReliability("c", {
      mode: "reverse_no_show",
      actor: "staff",
      note: "dispute check",
    });

    const afterMember = net.exportState().members.find(x => x.id === "c")!;
    expect(result.ok).toBe(true);
    expect(afterMember.strikes).toBe(2);
    expect(dbAfter.strikes).toBe(2);
    expect(afterMember.lastStrikeAt).toBe(T0);
    if (result.ok) expect(result.after.rawStrikes).toBe(2);
  });

  test("clearReliability(reverse_no_show) adopts the selected ledger decay anchor over an older local timestamp", async () => {
    const world = new Mini([{ id: "d", name: "Dee Park", age: 30 }]);
    await world.onboard("d");
    const now = world.clock.now();
    const state = world.net.exportState();
    const member = state.members.find(x => x.id === "d")!;
    member.noShows = 1;
    member.strikes = 2;
    member.lastStrikeAt = now - 31 * DAY;
    member.reliabilityProjected = true;

    const stored = {
      noShows: 0,
      strikes: 6,
      lateCancels4h: 2,
      completedSinceLastNoShow: 0,
      lastStrikeAt: now - DAY,
    };
    const baseCtx = world.ctx();
    const net = new ConsentNetwork({ seed: 1, maxNewPerDay: 0, engine: { cities: ["nyc"] } });
    net.init({
      ...baseCtx,
      snapshot: () => ({ ...baseCtx.snapshot(), reliability: { d: stored } }),
    });
    net.importState(state);

    const result = net.clearReliability("d", {
      mode: "reverse_no_show",
      actor: "staff",
      note: "reviewed dispute",
    });

    const afterMember = net.exportState().members.find(x => x.id === "d")!;
    const ledger = reliabilityRecoveryInfo(recordReliabilityChange(stored, "reverse_confirmed_no_show", now), now);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ledger.effectiveStrikes).toBe(4);
    expect(result.after.effectiveStrikes).toBe(4);
    expect(result.after.lastStrikeAt).toBe(ledger.lastStrikeAt);
    expect(afterMember.lastStrikeAt).toBe(stored.lastStrikeAt);
  });

  test("reverse_confirmed_no_show with mixed no-show and late-cancel strikes removes only the no-show charge", () => {
    const mixed = {
      noShows: 1,
      lateCancels4h: 1,
      strikes: 4,
      completedSinceLastNoShow: 0,
      lastStrikeAt: T0,
    };
    const reversed = recordReliabilityChange(mixed, "reverse_confirmed_no_show", T1);
    expect(reversed.noShows).toBe(0);
    expect(reversed.lateCancels4h).toBe(1);
    expect(reversed.strikes).toBe(2);
  });

  test("reverse_confirmed_no_show restores strikes floor when stored strikes fell below remaining non-no-show strikes", () => {
    const skewed = {
      noShows: 1,
      lateCancels4h: 1,
      strikes: 0,
      completedSinceLastNoShow: 0,
      lastStrikeAt: T0,
    };
    const reversed = recordReliabilityChange(skewed, "reverse_confirmed_no_show", T1);
    expect(reversed.noShows).toBe(0);
    expect(reversed.lateCancels4h).toBe(1);
    expect(reversed.strikes).toBe(2);
  });
});
