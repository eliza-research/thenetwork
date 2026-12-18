import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { inlineEngine, type EngineStep } from "../src/tick-engine.ts";
import { Mini } from "./mini.ts";

const QUESTION = "What activity would you like to try next?";

test("a deferred engine question is suppressed after the member writes, pauses, or 24 hours pass", async () => {
  const w = new Mini([
    { id: "a", name: "Alex Cruz", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "b", name: "Bryn Patel", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "c", name: "Cade Ortiz", age: 30, area: "Williamsburg", quietHours: [8, 22] },
    { id: "d", name: "Dana Ross", age: 30, area: "Williamsburg", quietHours: [21, 9] },
    { id: "e", name: "Eli Vega", age: 30, area: "Williamsburg", quietHours: [21, 9] },
  ], { app: "friendship", plans: false, growth: false, matchingEnabled: true, runHour: 9 });

  await w.onboard("a", "b", "c", "d", "e");

  const nextMorning = Date.UTC(2026, 9, 6, 13, 30);
  w.clock.set(nextMorning);
  const ids = ["a", "b", "c", "d", "e"];
  const withAsks: EngineStep = async request => {
    const result = await inlineEngine(request);
    return {
      ...result,
      asks: ids.map(memberId => ({
        kind: "ask",
        id: `ask:${memberId}`,
        memberId,
        reason: "few_facets",
        question: QUESTION,
        createdAt: request.input.now,
      })),
    };
  };
  await w.net.tick(w.clock.now(), withAsks);

  const asked = (id: string) => w.sent.filter(m => m.to === id && m.meta.type === "question" && m.body.includes(QUESTION));
  const msgsIn = (id: string) => w.net.memberList().find(m => m.id === id)?.msgsIn;
  expect(asked("a")).toHaveLength(0);
  expect(asked("b")).toHaveLength(0);
  expect(asked("c")).toHaveLength(0);
  expect(asked("d")).toHaveLength(0);
  expect(asked("e")).toHaveLength(0);

  const eMsgsBefore = msgsIn("e");
  w.clock.advance(HOUR);
  await w.say("a", "Good morning.");
  await w.say("b", "pause");
  w.members.find(m => m.id === "e")!.state = "paused";
  w.restart();

  await w.run(12 * HOUR);

  const afterFirstDay = {
    a: asked("a").length,
    b: asked("b").length,
    c: asked("c").length,
    d: asked("d").length,
    e: asked("e").length,
    eMsgsUnchanged: msgsIn("e") === eMsgsBefore,
  };

  w.members.find(m => m.id === "c")!.prefs.quietHours = [21, 9];
  w.clock.set(nextMorning + DAY + 4 * HOUR);
  await w.run(12 * HOUR);

  expect({ ...afterFirstDay, cAfterExpiry: asked("c").length }).toEqual({
    a: 0,
    b: 0,
    c: 0,
    d: 1,
    e: 0,
    eMsgsUnchanged: true,
    cAfterExpiry: 0,
  });
});
