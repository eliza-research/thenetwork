// spec/venueSelection.md: every recommended venue is neither visited nor rejected by any participant.
import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

const ASK = "Anything fun near Williamsburg this weekend?";

async function firstMeetup(swap: boolean) {
  const w = new Mini([
    { id: "b", name: "Bea Lane", age: 29, area: "Williamsburg", interests: ["music"] },
    { id: "c", name: "Cal Moss", age: 29, area: "Williamsburg", interests: ["music"] },
    { id: "a", name: "Ada Fern", age: 29, area: "Williamsburg", interests: ["music"] },
  ], { inlineJudge: holdEveryItem.inline, growth: false, plans: false });
  await w.onboard("b", "c", "a");

  await w.say("b", ASK);
  await w.say("c", ASK);
  const first = [...w.net.opps.values()].find(o => o.origin === "plans")!;
  expect([...first.participants].sort()).toEqual(["b", "c"]);
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === first.id), DAY);
  expect(w.net.decide(first.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["b", "c"]);
  const offered = { id: w.net.opps.get(first.id)!.venueId!, name: w.net.opps.get(first.id)!.venue! };
  if (swap) {
    await w.say("b", "Can we swap the venue?");
    expect(new Map(w.net.exportState().venues?.rejected ?? []).get("b")).toEqual([offered.id]);
  }
  const went = w.net.opps.get(first.id)!;
  await w.run(went.meetingAt! - HOUR - w.clock.now());
  for (const id of ["b", "c"]) await w.say(id, "On my way.");
  await w.runUntil(() => w.sent.some(m => m.to === "b" && m.meta.type === "feedback_request"), DAY);
  return { w, first, offered, went };
}

test.each([
  ["went to", false],
  ["turned down", true],
] as const)("a plans buddy is not sent back to a public place the other member %s", async (_case, swap) => {
  const { w, first, offered, went } = await firstMeetup(swap);
  await w.say("b", "It was good.");
  expect(new Map(w.net.exportState().venues?.visited ?? []).get("b")).toEqual([went.venueId]);
  expect(went.venueId === offered.id).toBe(!swap);

  await w.run(4 * DAY);
  const mark = w.mark();
  await w.say("b", ASK);
  expect(w.to("b", mark).at(-1)?.body).not.toContain(offered.name);
  await w.say("a", ASK);
  expect(w.to("a", mark).at(-1)?.body).toContain(offered.name);
  const second = [...w.net.opps.values()].find(o => o.origin === "plans" && o.id !== first.id)!;
  expect([...second.participants].sort()).toEqual(["a", "b"]);
  expect(second.fixedVenue?.id).not.toBe(offered.id);
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === second.id), DAY);
  expect(w.net.decide(second.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  const probeMark = w.mark();
  await w.answerProbes(["a", "b"]);
  const probe = w.to("b", probeMark).filter(m => m.meta.proposalId === second.id).map(m => m.body).join(" ");
  expect(probe).not.toBe("");
  expect(probe).not.toContain(offered.name);
});

test("a plans buddy visit that lands while the plan waits in review drops the plan before any probe", async () => {
  const { w, first, offered } = await firstMeetup(false);
  await w.say("b", ASK);
  await w.say("a", ASK);
  const second = [...w.net.opps.values()].find(o => o.origin === "plans" && o.id !== first.id)!;
  expect([...second.participants].sort()).toEqual(["a", "b"]);
  expect(second.fixedVenue?.id).toBe(offered.id);
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === second.id), DAY);

  await w.say("b", "It was good.");
  expect(new Map(w.net.exportState().venues?.visited ?? []).get("b")).toEqual([offered.id]);
  const meetings = w.meetings.length;
  const probeMark = w.mark();
  expect(w.net.decide(second.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["a", "b"], () => "yes", DAY);
  expect(w.sent.slice(probeMark).filter(m => m.meta.proposalId === second.id)).toEqual([]);
  expect(w.meetings.length).toBe(meetings);
  expect(w.net.opps.get(second.id)!.stage).toBe("closed");
});
