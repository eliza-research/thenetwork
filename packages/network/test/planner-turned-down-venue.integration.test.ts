// spec/venueSelection.md: a recommended venue is not one a participant rejected.
import { expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

const ids = ["a", "b", "c", "d", "e", "f"];
const members = ids.map(id => ({ id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Prospect Heights", interests: ["coffee", "climbing"] }));
const PLACE = { id: "grand-army-greenmarket", name: "Grand Army Plaza Greenmarket" };
const ASK = "Anything fun near Prospect Heights this weekend?";

test.each([
  ["turned it down", true],
  ["kept it", false],
] as const)("a group plan names a public place only if the member did not turn it down (%s)", async (_case, swap) => {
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
  if (swap) await w.say("a", "Can we swap the venue?");
  expect(new Map(w.net.exportState().venues?.rejected ?? []).get("a")).toEqual(swap ? [PLACE.id] : undefined);
  await w.say("a", "I can't make it anymore.");
  expect(opp(buddy.id).stage).toBe("closed");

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
  if (swap) expect(invite).not.toContain(PLACE.name);
  else expect(invite).toContain(PLACE.name);
});
