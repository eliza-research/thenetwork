import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

test("a deferred feedback prompt is suppressed after attendance settles", async () => {
  const results: Record<string, { prompts: number; awaiting: string; finalized: boolean }> = {};
  for (const mode of ["settled", "open"] as const) {
    const w = new Mini([
      { id: "a", name: "Ana Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [16, 9] },
      { id: "b", name: "Ben Ito", age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], quietHours: [23, 8] },
    ], { seed: 1, inlineJudge: holdEveryItem.inline, growth: false });

    w.clock.advance(4 * DAY);
    await w.onboard("a", "b");
    const id = w.propose(["a", "b"], { category: "hobby", objective: "a climbing session" });
    await w.runUntil(() => w.net.reviewQueue().some(q => q.oppId === id), DAY);
    expect(w.net.decide(id, "approve", { reviewer: "staff" })).toEqual({ ok: true });
    await w.answerProbes(["a", "b"]);
    expect(w.meetings.length).toBe(1);
    const at = w.meetings[0]!.at;

    const prompts = () => w.sent.filter(m => m.to === "a" && m.meta.type === "feedback_request").length;
    w.members.find(m => m.id === "a")!.prefs.quietHours = [8, 22];
    w.clock.set(at + 18 * HOUR);
    await w.net.tick(w.clock.now());
    expect(w.net.exportState().opps.find(o => o.id === id)?.stage).toBe("done");
    expect(prompts()).toBe(0);

    if (mode === "settled") {
      w.clock.set(at + 4 * DAY + HOUR);
      await w.net.tick(w.clock.now());
      expect(w.net.exportState().opps.find(o => o.id === id)?.finalized).toBe(true);
      w.restart();
      w.members.find(m => m.id === "a")!.prefs.quietHours = [23, 8];
      w.clock.set(at + 4 * DAY + 3 * HOUR);
      await w.net.tick(w.clock.now());
    } else {
      w.restart();
      w.members.find(m => m.id === "a")!.prefs.quietHours = [23, 8];
      w.clock.set(at + 20 * HOUR);
      await w.net.tick(w.clock.now());
    }

    results[mode] = {
      prompts: prompts(),
      awaiting: w.net.memberList().find(m => m.id === "a")?.awaiting?.kind ?? "none",
      finalized: Boolean(w.net.exportState().opps.find(o => o.id === id)?.finalized),
    };
  }

  expect(results).toEqual({
    settled: { prompts: 0, awaiting: "none", finalized: true },
    open: { prompts: 1, awaiting: "feedback", finalized: false },
  });
});
