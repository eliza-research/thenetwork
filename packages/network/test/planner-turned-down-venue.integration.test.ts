// spec/venueSelection.md: a recommended venue is not one a participant rejected.
import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

const ids = ["a", "b", "c", "d", "e", "f"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));
const PLACE = { id: "grand-army-greenmarket", name: "Grand Army Plaza Greenmarket" };
const ASK = "Anything fun near Prospect Heights this weekend?";

test.each([
  ["turned it down", "swap"],
  ["turned it down in the stored history", "history"],
  ["kept it", "none"],
] as const)("a group plan names a public place only if the member did not turn it down (%s)", async (_case, refusal) => {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true, growth: false, plansConfig: { crews: { minPlans: 2 } } });
  await w.onboard(...ids);
  const opp = (id: string) => w.net.exportState().opps.find(o => o.id === id)!;

  await w.say("a", ASK);
  await w.say("b", ASK);
  const buddy = [...w.net.opps.values()].find(o => o.origin === "plans")!;
  expect(buddy.fixedVenue?.id).toBe(PLACE.id);
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === buddy.id), DAY);
  expect(w.net.decide(buddy.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["a", "b"]);
  expect(opp(buddy.id)).toMatchObject({ stage: "scheduled", venueId: PLACE.id });
  if (refusal === "swap") await w.say("a", "Can we swap the venue?");
  expect(new Map(w.net.exportState().venues?.rejected ?? []).get("a")).toEqual(refusal === "swap" ? [PLACE.id] : undefined);
  await w.say("a", "I can't make it anymore.");
  expect(opp(buddy.id).stage).toBe("closed");
  if (refusal === "history") w.net.setVenueRuntimeContext({ memberVenueHistory: new Map([["a", { visited: [], rejected: [PLACE.id] }]]) });

  const seen = new Set<string>();
  let invite: string | undefined;
  for (let round = 0; round < 4 && !invite; round++) {
    expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner" && !seen.has(q.oppId)), 14 * DAY)).toBe(true);
    const q = w.net.reviewQueue().find(q => q.origin === "planner" && !seen.has(q.oppId))!;
    seen.add(q.oppId);
    if (!opp(q.oppId).plan!.invited.includes("a")) {
      expect(w.net.review(q.oppId, "reject", { reviewer: "staff", revision: q.revision })).toBe(true);
      continue;
    }
    const mark = w.mark();
    expect(w.net.review(q.oppId, "approve", { reviewer: "staff", revision: q.revision })).toBe(true);
    expect(await w.runUntil(() => w.to("a", mark).some(m => m.meta.type === "plan_probe"), 4 * DAY)).toBe(true);
    invite = w.to("a", mark).find(m => m.meta.type === "plan_probe")!.body;
  }
  expect(invite).toMatch(/Want in\?/);
  if (refusal !== "none") expect(invite).not.toContain(PLACE.name);
  else expect(invite).toContain(PLACE.name);
});

const awaitingKind = (w: Mini, id: string) => w.net.memberList().find(m => m.id === id)?.awaiting?.kind;

test.each([
  ["turned it down", true],
  ["kept it", false],
] as const)("a crew session invites a member to the crew place only if they did not turn it down (%s)", async (_case, swap) => {
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: true, matchingEnabled: true, growth: false });
  await w.onboard(...ids);
  const opp = (id: string) => w.net.exportState().opps.find(o => o.id === id)!;
  const meet = async (oppId: string, going: string[]) => {
    await w.run(Math.max(0, opp(oppId).plan!.window.start + HOUR - w.clock.now()));
    for (const id of going) await w.say(id, "Thanks for arranging this.");
    await w.run(3 * HOUR);
    for (const id of going) await w.say(id, "We all came, it was great. I'd do it again.");
  };
  const goingOf = (oppId: string) => opp(oppId).status.filter(([, s]) => s === "yes").map(([id]) => id);

  expect(await w.runUntil(() => w.net.reviewQueue().some(q => q.origin === "planner"), 14 * DAY)).toBe(true);
  const q = w.net.reviewQueue().find(q => q.origin === "planner")!;
  expect(w.net.review(q.oppId, "approve", { reviewer: "staff", revision: q.revision })).toBe(true);
  await w.answerProbes(ids);
  expect(opp(q.oppId).stage).toBe("scheduled");
  const seeded = goingOf(q.oppId);
  await meet(q.oppId, seeded);
  expect(w.log("crew_offered")).toHaveLength(1);
  for (const id of seeded) {
    expect(await w.runUntil(() => awaitingKind(w, id) === "crew", 2 * DAY)).toBe(true);
    await w.say(id, "Yes, I'm in.");
  }
  const crew = w.net.exportState().plans!.crews[0]!;
  expect(crew.members.length).toBeGreaterThanOrEqual(4);

  const sessionIds = () => w.net.exportState().opps.filter(o => o.plan?.crewId === crew.id).map(o => o.id);
  expect(await w.runUntil(() => w.net.reviewQueue().some(q => sessionIds().includes(q.oppId)), 14 * DAY)).toBe(true);
  const first = w.net.reviewQueue().find(q => sessionIds().includes(q.oppId))!;
  expect(w.net.review(first.oppId, "approve", { reviewer: "staff", revision: first.revision })).toBe(true);
  await w.answerProbes(crew.members);
  expect(opp(first.oppId)).toMatchObject({ stage: "scheduled", venueId: crew.venueId });
  const target = goingOf(first.oppId).find(id => id !== opp(first.oppId).plan!.hostId)!;
  if (swap) await w.say(target, "That place is too far for me, can we go somewhere closer?");
  expect(new Map(w.net.exportState().venues?.rejected ?? []).get(target)?.includes(crew.venueId!) ?? false).toBe(swap);
  await meet(first.oppId, goingOf(first.oppId));
  expect(opp(first.oppId).stage).toBe("done");

  expect(await w.runUntil(() => w.net.reviewQueue().some(q => sessionIds().includes(q.oppId) && q.oppId !== first.oppId), 14 * DAY)).toBe(true);
  const next = w.net.reviewQueue().find(q => sessionIds().includes(q.oppId) && q.oppId !== first.oppId)!;
  expect(opp(next.oppId).plan).toMatchObject({ venueId: crew.venueId });
  const others = crew.members.filter(id => id !== target);
  expect(opp(next.oppId).plan!.invited).toEqual(expect.arrayContaining(others));
  expect(opp(next.oppId).plan!.invited.includes(target)).toBe(!swap);
  const mark = w.mark();
  expect(w.net.review(next.oppId, "approve", { reviewer: "staff", revision: next.revision })).toBe(true);
  await w.answerProbes(others);
  expect(w.to(target, mark).some(m => m.meta.type === "plan_probe" && m.meta.proposalId === next.oppId)).toBe(!swap);
  expect(others.some(id => w.to(id, mark).some(m => m.meta.type === "plan_probe" && m.meta.proposalId === next.oppId))).toBe(true);
});
