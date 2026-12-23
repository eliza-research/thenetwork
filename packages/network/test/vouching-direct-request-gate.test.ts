import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import {
  evaluateMemberAccess,
  type MemberVouchAccess,
  type VouchMemberRecord,
  type VouchingMode,
} from "../src/vouching-modes.ts";

// Direct-request matching must apply the same live vouch decision as the engine
// pack rule (withVouchingPack): in strict_vouch_only a waitlisted member
// (canEnterMatching: false) is excluded from matching, as requester and as
// candidate, on the first ask, on repeats, on the scheduled retry, and when
// staff approve a held item after the vouch was revoked. Soft mode admits
// everyone, and no vouchAccessOf (mode off) changes nothing.

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

const record = (memberId: string, isSeedVoucher: boolean): VouchMemberRecord => ({
  memberId, isAdult: true, verifiedIdentity: true, isSeedVoucher,
  cleanMeetups: 0, banned: false, safetyHold: false, vouchingRevoked: false,
  abuseStrikesAsVoucher: 0, slashedVouches: 0, joinedAt: 0,
});
const access = (memberId: string, mode: VouchingMode, isSeedVoucher = false): MemberVouchAccess =>
  evaluateMemberAccess(record(memberId, isSeedVoucher), [], mode);
const waitlisted = (id: string) => access(id, "strict_vouch_only");
const seed = (id: string) => access(id, "strict_vouch_only", true);

function world(accessById: Map<string, MemberVouchAccess>) {
  return new Mini([climber, belayer], {
    seed: 1,
    inlineJudge: holdEveryItem.inline,
    onboardingRequests: false,
    vouchAccessOf: id => accessById.get(id),
  });
}

const requestOpps = (x: Mini) => x.net.exportState().opps.filter(o => o.origin === "request");

test("strict mode: a waitlisted requester and candidate never enter direct-request matching", async () => {
  const x = world(new Map([["a", waitlisted("a")], ["b", waitlisted("b")]]));
  await x.onboard("a", "b");
  expect(waitlisted("a")).toMatchObject({ canEnterMatching: false, tier: "waitlisted" });

  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(0);
  expect(x.net.searchFor(x.net.member("a"), { category: "hobby", desireId: "climbing_partner", tags: ["climbing"] })).toEqual([]);

  // A repeat ask past the one-hour re-search interval still finds nobody.
  await x.run(61 * 60_000);
  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(0);
});

test("strict mode: a seeded requester is not matched with a waitlisted candidate", async () => {
  const x = world(new Map([["a", seed("a")], ["b", waitlisted("b")]]));
  await x.onboard("a", "b");

  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(0);
  expect(x.net.searchFor(x.net.member("a"), { category: "hobby", desireId: "climbing_partner", tags: ["climbing"] })).toEqual([]);
});

test("strict mode: a waitlisted requester is not matched with a seeded candidate", async () => {
  const x = world(new Map([["a", waitlisted("a")], ["b", seed("b")]]));
  await x.onboard("a", "b");

  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(0);
});

test("soft mode: unvouched members are still admitted to direct-request matching", async () => {
  const soft = (id: string) => access(id, "soft_priority_vouch");
  expect(soft("a")).toMatchObject({ canEnterMatching: true });
  const x = world(new Map([["a", soft("a")], ["b", soft("b")]]));
  await x.onboard("a", "b");

  await x.say("a", "Find me a climbing partner.");
  const opps = requestOpps(x);
  expect(opps).toHaveLength(1);
  expect(opps[0]!.participants).toEqual(["a", "b"]);
});

test("mode off (no vouch decision wired): direct-request matching is unchanged", async () => {
  const x = new Mini([climber, belayer], { seed: 1, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");

  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(1);
});

test("strict mode: staff approval is refused when the vouch was revoked during review", async () => {
  const accessById = new Map([["a", seed("a")], ["b", seed("b")]]);
  const x = world(accessById);
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const opp = requestOpps(x)[0]!;
  await x.net.tick(x.clock.now());
  expect(x.net.exportState().opps.find(o => o.id === opp.id)!.stage).toBe("review");

  // The requester's only vouch is revoked while the item waits for staff.
  accessById.set("a", waitlisted("a"));
  expect(x.net.decide(opp.id, "approve", { reviewer: "sim_staff" })).toEqual({ ok: false, reason: "vouch_required" });
  expect(x.net.exportState().opps.find(o => o.id === opp.id)!.stage).toBe("closed");
  expect(x.probed("a")).toBe(false);
  expect(x.probed("b")).toBe(false);
});

test("strict mode: the scheduled retry waits while waitlisted and searches once admitted", async () => {
  const accessById = new Map([["a", waitlisted("a")], ["b", waitlisted("b")]]);
  const x = world(accessById);
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  expect(requestOpps(x)).toHaveLength(0);

  // The daily scheduled retry (spec/memberRequest.md: a scheduled attempt
  // still requires a currently eligible member) finds nobody while waitlisted.
  await x.run(25 * HOUR);
  expect(requestOpps(x)).toHaveLength(0);

  // Once both are admitted, the standing request is retried and matched.
  accessById.set("a", seed("a"));
  accessById.set("b", seed("b"));
  expect(await x.runUntil(() => requestOpps(x).length === 1, 2 * 24 * HOUR)).toBe(true);
});
