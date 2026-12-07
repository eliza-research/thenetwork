import { describe, expect, test } from "vitest";
import { copy } from "../src/copy.ts";
import { Mini } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

describe("calendar and weekly opt-in with a polite frame", () => {
  test("a polite CALENDAR reply records the same opt-in", async () => {
    for (const text of ["CALENDAR please", "thanks, calendar", "please calendar", "calendar, thank you so much", "thanks so much, calendar", "calendar, thanks so much", "thanks a lot, calendar", "calendar, thanks a lot"]) {
      const w = new Mini([climber("a", "Ana Diaz")]);
      await w.onboard("a");
      const from = w.mark();
      await w.say("a", text);
      expect(w.to("a", from).map(s => s.body), text).toEqual([copy.calendarOptIn]);
      expect(w.logs.filter(l => l.kind === "calendar_consent").at(-1)?.detail, text).toMatchObject({ on: true });
    }
  });

  test("a polite WEEKLY reply records the same opt-in", async () => {
    for (const text of ["WEEKLY please", "thanks, weekly", "please weekly", "weekly, thank you so much", "thanks so much, weekly", "weekly, thanks so much", "thanks a lot, weekly", "weekly, thanks a lot"]) {
      const w = new Mini([climber("a", "Ana Diaz")]);
      await w.onboard("a");
      const from = w.mark();
      await w.say("a", text);
      expect(w.to("a", from).map(s => s.body), text).toEqual([copy.weeklyOptIn]);
      expect(w.logs.filter(l => l.kind === "weekly_checkin_consent").at(-1)?.detail, text).toMatchObject({ on: true });
    }
  });

  test("quoted, conditional, and question forms do not opt in", async () => {
    const w = new Mini([climber("a", "Ana Diaz")]);
    await w.onboard("a");
    for (const text of ["she said calendar please", "calendar please if it rains", "should I reply weekly please", "weekly please if it rains"]) {
      const from = w.mark();
      await w.say("a", text);
      expect(w.to("a", from).map(s => s.body), text).not.toContain(copy.calendarOptIn);
      expect(w.to("a", from).map(s => s.body), text).not.toContain(copy.weeklyOptIn);
    }
    expect(w.logs.filter(l => l.kind === "calendar_consent")).toHaveLength(0);
    expect(w.logs.filter(l => l.kind === "weekly_checkin_consent")).toHaveLength(0);
  });
});
