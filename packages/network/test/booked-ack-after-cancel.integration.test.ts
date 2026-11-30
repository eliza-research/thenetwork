import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

// spec/opportunityLifecycle.md, "A closed booking releases its pending replies"
test("a booked confirmation held for folding does not ride the later cancellation notice", async () => {
  const pair = ["a", "b"];
  const w = new Mini(pair.map((id, i) => ({
    id, name: ["Ana Diaz", "Ben Ito"][i]!, age: 30, area: "Greenpoint",
    interests: ["climbing", "hiking"], skills: ["belaying"],
  })), { plans: false, growth: false });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  const meetingAt = w.net.exportState().opps.find(item => item.id === id)!.meetingAt!;
  const lastIn = w.mark();
  expect(await w.runUntil(() => w.to("b", lastIn).some(s => s.body.startsWith("Still good for")), meetingAt - w.clock.now())).toBe(true);
  await w.say("b", "Yes, see you there");
  const before = w.mark();
  await w.say("a", "Sorry, I can't make it today");
  expect(w.net.exportState().opps.find(item => item.id === id)?.stage).toBe("closed");
  expect(w.to("b", before).map(m => m.body)).toEqual([
    "Quick update: this one is off now, sorry about that. I'll look for another time.",
  ]);
});
