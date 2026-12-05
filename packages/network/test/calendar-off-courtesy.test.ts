import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

async function optedIn() {
  const w = new Mini([climber("a", "Ana Diaz")]);
  await w.onboard("a");
  await w.say("a", "CALENDAR");
  expect(w.to("a").map(s => s.body)).toContain(copy.calendarOptIn);
  return w;
}

describe("calendar and weekly opt-out with a courtesy tail", () => {
  test("'CALENDAR OFF please' turns the calendar off and says so", async () => {
    const w = await optedIn();
    const from = w.mark();
    await w.say("a", "CALENDAR OFF please");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.calendarOff]);
    expect(w.logs.filter(l => l.kind === "calendar_consent").at(-1)?.detail).toMatchObject({ on: false });
  });

  test("'WEEKLY OFF, thanks' turns the weekly check-in off", async () => {
    const w = new Mini([climber("a", "Ana Diaz")]);
    await w.onboard("a");
    await w.say("a", "WEEKLY");
    const from = w.mark();
    await w.say("a", "WEEKLY OFF, thanks");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.weeklyOff]);
    expect(w.logs.filter(l => l.kind === "weekly_checkin_consent").at(-1)?.detail).toMatchObject({ on: false });
  });

  test("'calendar please' turns the calendar on and says so", async () => {
    const w = new Mini([climber("a", "Ana Diaz")]);
    await w.onboard("a");
    const from = w.mark();
    await w.say("a", "calendar please");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.calendarOptIn]);
    expect(w.logs.filter(l => l.kind === "calendar_consent").at(-1)?.detail).toMatchObject({ on: true });
  });

  test("'weekly please' turns the weekly check-in on", async () => {
    const w = new Mini([climber("a", "Ana Diaz")]);
    await w.onboard("a");
    const from = w.mark();
    await w.say("a", "weekly please");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.weeklyOptIn]);
    expect(w.logs.filter(l => l.kind === "weekly_checkin_consent").at(-1)?.detail).toMatchObject({ on: true });
  });

  test("'weekly check in off' turns the weekly check-in off", async () => {
    const w = new Mini([climber("a", "Ana Diaz")]);
    await w.onboard("a");
    await w.say("a", "WEEKLY");
    const from = w.mark();
    await w.say("a", "weekly check in off");
    expect(w.to("a", from).map(s => s.body)).toEqual([copy.weeklyOff]);
    expect(w.logs.filter(l => l.kind === "weekly_checkin_consent").at(-1)?.detail).toMatchObject({ on: false });
  });

  test("quoted, conditional, and question forms do not turn anything off", async () => {
    const w = await optedIn();
    for (const text of ["she said calendar off please", "calendar off if it rains", "should I reply calendar off please", "calendar off please tomorrow"]) {
      const from = w.mark();
      await w.say("a", text);
      expect(w.to("a", from).map(s => s.body)).not.toContain(copy.calendarOff);
    }
    expect(w.logs.filter(l => l.kind === "calendar_consent").at(-1)?.detail).toMatchObject({ on: true });
  });
});
