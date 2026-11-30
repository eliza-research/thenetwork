import { describe, expect, test } from "vitest";
import { fromLocal, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";

const tz = "America/New_York";

describe("weekly check-in adult eligibility", () => {
  const setupSundayMember = async (
    mutateState?: (saved: ReturnType<Mini["net"]["exportState"]>) => void,
    optIn = true,
  ) => {
    const w = new Mini([{ id: "a", name: "Ana", age: 30 }], { growth: false, matchingEnabled: false });
    w.clock.set(fromLocal(2026, 10, 24, 12, tz));
    await w.onboard("a");
    w.clock.set(fromLocal(2026, 10, 25, 13, tz));
    if (optIn) await w.say("a", "WEEKLY");
    if (mutateState) {
      const saved = w.net.exportState();
      mutateState(saved);
      w.net.importState(saved);
    }
    return w;
  };

  test("WEEKLY opt-in requires a known adult while WEEKLY OFF still clears opt-in", async () => {
    const doubted = await setupSundayMember(saved => {
      saved.members.find(m => m.id === "a")!.minorSignal = true;
    }, false);
    const beforeOptIn = doubted.mark();
    await doubted.say("a", "WEEKLY");
    expect(doubted.net.exportState().members.find(m => m.id === "a")?.weekly).not.toBe(true);
    expect(doubted.to("a", beforeOptIn).some(m => /check in every sunday/i.test(m.body))).toBe(false);

    const optOut = await setupSundayMember(saved => {
      const a = saved.members.find(m => m.id === "a")!;
      a.minor = true;
      a.minorSignal = true;
    });
    await optOut.say("a", "WEEKLY OFF");
    expect(optOut.net.exportState().members.find(m => m.id === "a")?.weekly).toBe(false);
  });

  test("weeklyCheckins does not send to a member with an open minor signal or age conflict, while an eligible adult still receives it", async () => {
    const minorSignal = await setupSundayMember(saved => {
      saved.members.find(m => m.id === "a")!.minorSignal = true;
    });
    await minorSignal.run(10 * HOUR);
    expect(minorSignal.to("a").some(message => message.meta.checkIn)).toBe(false);

    const ageConflict = await setupSundayMember(saved => {
      saved.members.find(m => m.id === "a")!.ageConflict = true;
    });
    await ageConflict.run(10 * HOUR);
    expect(ageConflict.to("a").some(message => message.meta.checkIn)).toBe(false);

    const active = await setupSundayMember();
    expect(await active.runUntil(() => active.to("a").some(message => message.meta.checkIn), 10 * HOUR)).toBe(true);
  });

  test("a deferred weekly check-in does not flush after an open minor signal or age conflict", async () => {
    const runDeferred = async (mutateState: (saved: ReturnType<Mini["net"]["exportState"]>) => void) => {
      const w = await setupSundayMember(saved => {
        saved.deferred.push({
          memberId: "a",
          body: "What's your week like? Any days that are good for meeting people?",
          meta: { type: "checkin", proactive: false, checkIn: true },
          kind: "checkin",
          o: { hook: { t: "checkin" } },
          timing: "slot",
        });
        mutateState(saved);
      });
      const from = w.mark();
      await w.run(10 * HOUR);
      return w.to("a", from).some(message => message.meta.checkIn);
    };

    expect(await runDeferred(saved => { saved.members.find(m => m.id === "a")!.minorSignal = true; })).toBe(false);
    expect(await runDeferred(saved => { saved.members.find(m => m.id === "a")!.ageConflict = true; })).toBe(false);
  });
});
