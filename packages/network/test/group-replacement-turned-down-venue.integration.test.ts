// spec/venueSelection.md: a recommended venue is not one a participant rejected.
// spec/bookedGroupReplacement.md: a replacement uses a current reviewed alternate.
import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini, START } from "./mini.ts";

const ids = ["a", "b", "c", "d", "e"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));
const PLACE = { id: "grand-army-greenmarket", name: "Grand Army Plaza Greenmarket" };
const ASK = "Anything fun near Prospect Heights this weekend?";

test.each([
  ["turned it down", "chat"],
  ["turned it down in loaded history", "history"],
  ["kept it", "none"],
] as const)("a booked group replacement seats an alternate only at a place they did not turn down (%s)", async (_case, source) => {
  const swap = source !== "none";
  const w = new Mini(members, { inlineJudge: holdEveryItem.inline, plans: false, matchingEnabled: true, growth: false });
  await w.onboard(...ids);
  const opp = (id: string) => w.net.exportState().opps.find(o => o.id === id)!;
  const now = w.clock.now();
  const state = w.net.exportState();
  const stated = { windows: [{ start: now, end: now + 12 * DAY }], at: now - 1, until: now + 12 * DAY };
  w.net.importState({ ...state, members: state.members.map(m => ({ ...m, stated })) });

  const start = START + 5 * DAY - 3 * HOUR;
  const plan: plans.Plan = {
    id: "group_replacement_turned_down", city: "nyc", activityId: "coffee_crawl", venueId: PLACE.id,
    place: { name: PLACE.name, area: "Prospect Heights" }, window: { start, end: start + 90 * MINUTE },
    invited: ["a", "b", "c"], alternates: ["d"], partner: false, size: { min: 3, target: 3, max: 3 }, quorum: 3,
    probeDeadline: start - 2 * DAY, score: 0.6, u: {}, familiar: {}, createdAt: now, category: "social",
  };
  const group = w.net["submitPlan"](plan, now)!.id;
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === group), DAY);
  expect(w.net.decide(group, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["a", "b", "c"]);
  expect(opp(group)).toMatchObject({ stage: "scheduled", meetingAt: start });

  await w.say("d", ASK);
  await w.say("e", ASK);
  const buddy = [...w.net.opps.values()].find(o => o.origin === "plans")!;
  expect(buddy.fixedVenue?.id).toBe(PLACE.id);
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === buddy.id), DAY);
  expect(w.net.decide(buddy.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["d", "e"]);
  expect(opp(buddy.id)).toMatchObject({ stage: "scheduled", venueId: PLACE.id });
  if (source === "chat") await w.say("d", "Can we swap the venue?");
  if (source === "history") w.net.setVenueRuntimeContext({ memberVenueHistory: new Map([["d", { visited: [], rejected: [PLACE.id] }]]) });
  expect(new Map(w.net.exportState().venues?.rejected ?? []).get("d")).toEqual(source === "chat" ? [PLACE.id] : undefined);
  await w.say("d", "I can't make it anymore.");
  expect(opp(buddy.id).stage).toBe("closed");

  await w.say("c", "I can't make it anymore.");
  expect(opp(group)).toMatchObject({ stage: "closed", closedFrom: "scheduled" });
  const replacement = w.net.exportState().opps.find(o => o.replacementFor === group);
  if (!swap) expect(replacement).toMatchObject({ participants: ["a", "b", "d"], plan: { venueId: PLACE.id } });
  const mark = w.mark();
  if (replacement) {
    await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === replacement.id), DAY);
    expect(w.net.decide(replacement.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
    await w.runUntil(() => w.to("d", mark).some(m => m.meta.type === "plan_probe"), DAY);
  }
  const invite = w.to("d", mark).find(m => m.meta.type === "plan_probe")?.body;
  if (swap) expect(invite).toBeUndefined();
  else expect(invite).toContain(PLACE.name);
});
