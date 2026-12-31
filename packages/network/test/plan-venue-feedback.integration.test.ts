// spec/venueSelection.md: every recommended venue is neither visited nor rejected by any participant.
import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

const ASK = "Anything fun near Williamsburg this weekend?";

test.each([
  ["It was good.", "visited"],
  ["It was good, but the place was way too loud.", "rejected"],
  ["Fun time, loved the place.", "visited"],
  ["Nice people. I won't go back there.", "rejected"],
  ["I didn’t go. It looks like a nice park.", "absent"],
  ["I couldn't make it. The train was too crowded.", "absent"],
  ["I didn't go. I won't go back there.", "rejected"],
] as const)("feedback %j after a plans meetup keeps the place out of the next list", async (reply, store) => {
  const w = new Mini([
    { id: "b", name: "Bea Lane", age: 29, area: "Williamsburg", interests: ["music"] },
    { id: "c", name: "Cal Moss", age: 29, area: "Williamsburg", interests: ["music"] },
  ], { inlineJudge: holdEveryItem.inline, growth: false, plans: false });
  await w.onboard("b", "c");

  await w.say("b", ASK);
  await w.say("c", ASK);
  const first = [...w.net.opps.values()].find(o => o.origin === "plans")!;
  await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === first.id), DAY);
  expect(w.net.decide(first.id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
  await w.answerProbes(["b", "c"]);
  const went = w.net.opps.get(first.id)!;
  const place = { id: went.venueId!, name: went.venue! };
  await w.run(went.meetingAt! - HOUR - w.clock.now());
  for (const id of ["b", "c"]) await w.say(id, "On my way.");
  await w.runUntil(() => w.sent.some(m => m.to === "b" && m.meta.type === "feedback_request"), DAY);

  await w.say("b", reply);

  await w.restart();
  await w.run(4 * DAY);
  const mark = w.mark();
  await w.say("b", ASK);
  const list = w.to("b", mark).at(-1)?.body ?? "";
  expect(list).not.toBe("");
  if (store === "absent") {
    const venueState = w.net.exportState().venues;
    expect.soft(new Map(venueState?.visited ?? []).get("b") ?? []).not.toContain(place.id);
    expect.soft(new Map(venueState?.rejected ?? []).get("b") ?? []).not.toContain(place.id);
    expect(list).toContain(place.name);
    return;
  }
  expect(list).not.toContain(place.name);
  expect(new Map(w.net.exportState().venues?.[store] ?? []).get("b")).toEqual([place.id]);
});
