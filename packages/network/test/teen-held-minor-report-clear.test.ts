import { expect, test } from "vitest";
import type { MemberId } from "@thenetwork/core";
import { Mini, type Spec } from "./mini.ts";

const climber = (id: string, name: string, age: number): Spec => ({
  id, name, age, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" }],
});

test("clearing teen doubt dismisses a held minor report, so the teen leaves the pool holds after the lift", async () => {
  const w = new Mini([climber("t16", "Tess Ruiz", 16), climber("t17", "Uma Park", 17)], { app: "friends" });
  Object.assign(w.members.find(m => m.id === "t16")!, { birthKey: 20100315, birthExact: true, ageConflict: false, teenBarred: false });
  Object.assign(w.members.find(m => m.id === "t17")!, { birthKey: 20090601, birthExact: true, ageConflict: false, teenBarred: false });
  await w.onboard("t16", "t17");

  await w.say("t16", "report Uma Park, she is 15");
  const report = w.net.safetyReports().find(r => r.subjectId === "t17" && r.kind === "minor");
  expect(report?.status).toBe("open");

  // Staff hold the teen on that report, then clear the doubt and lift the hold:
  // every staff step is done, so nothing may keep the teen out of the pool.
  expect(w.net.holdMember("t17", "safety-s", "checking the report", report!.id)).toEqual({ ok: true });
  expect(w.net.safetyReports().find(r => r.id === report!.id)?.status).toBe("held");
  expect(w.net.clearMinorSignal("t17", "safety-s", "checked the birth date")).toEqual({ ok: true });
  expect(w.net.safetyReports().find(r => r.id === report!.id)?.status).toBe("dismissed");
  expect(w.net.liftHold("t17", "safety-s", "report resolved")).toEqual({ ok: true });
  expect(w.net.teenPoolHolds()).not.toContain("t17" as MemberId);
});
