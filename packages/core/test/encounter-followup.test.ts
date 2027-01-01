// spec/encounterFollowup.md, "Story: Schedule follow-ups outside quiet hours"
// spec/encounterFollowup.md, "Story: Enforce opt-out, quiet hours, and message caps before sending"
import { describe, expect, test } from "vitest";
import {
  canSendFollowup,
  computeFollowupLocalHour,
  followupEveningCutoffHour,
  followupIsNextDay,
  followupQuietEndHour,
  followupQuietStartHour,
  lawDailyCapNeverExceedsThree,
  lawEveningEncounterDefersToNextMorning,
  lawFollowupHourOutsideQuietHours,
  lawOptedOutNeverGetsFollowup,
  lawQuietHoursNeverSendsFollowup,
  lawRemindersNeverExceedTwo,
  lawWorkIntroFollowsUpAtTen,
  maxFollowupDailyCap,
  maxFollowupReminders,
  workIntroFollowupHour,
} from "../src/generated/encounterFollowup.ts";
import { fromLocal, localParts } from "../src/time.ts";
import { computeFollowupTimestamp, evaluateFollowupSend } from "../src/venues.ts";

describe("encounterFollowup scheduling outside quiet hours", () => {
  test("daytime encounters follow up +2h clamped to [9, 20), evening waits until 09:00 next day, work intros use 10:00", () => {
    expect(followupQuietEndHour).toBe(9);
    expect(followupQuietStartHour).toBe(20);
    expect(followupEveningCutoffHour).toBe(16);
    expect(workIntroFollowupHour).toBe(10);

    // Pure rule boundaries
    expect(computeFollowupLocalHour(6, false)).toBe(9);
    expect(computeFollowupLocalHour(7, false)).toBe(9);
    expect(computeFollowupLocalHour(10, false)).toBe(12);
    expect(computeFollowupLocalHour(16, false)).toBe(18);
    expect(followupIsNextDay(16)).toBe(false);
    expect(followupIsNextDay(17)).toBe(true);
    expect(computeFollowupLocalHour(17, false)).toBe(9);
    expect(computeFollowupLocalHour(23, false)).toBe(9);
    expect(computeFollowupLocalHour(14, true)).toBe(10);
    expect(computeFollowupLocalHour(21, true)).toBe(10);

    for (const h of [0, 5, 6, 7, 10, 14, 16, 17, 20, 23]) {
      expect(lawFollowupHourOutsideQuietHours(h, false)).toBe(true);
      expect(lawFollowupHourOutsideQuietHours(h, true)).toBe(true);
      expect(lawEveningEncounterDefersToNextMorning(h)).toBe(true);
      expect(lawWorkIntroFollowsUpAtTen(h)).toBe(true);
    }

    // Production computeFollowupTimestamp integration
    const tz = "America/New_York";
    const lunchEnd = fromLocal(2026, 10, 14, 13.5, tz);
    const lunchFollowup = computeFollowupTimestamp(lunchEnd, tz, false);
    expect(lunchFollowup.nextDay).toBe(false);
    expect(localParts(lunchFollowup.scheduledAt, tz)).toMatchObject({ day: 14, hour: 15, minute: 30 });

    const dinnerEnd = fromLocal(2026, 10, 14, 19.0, tz);
    const dinnerFollowup = computeFollowupTimestamp(dinnerEnd, tz, false);
    expect(dinnerFollowup.nextDay).toBe(true);
    expect(localParts(dinnerFollowup.scheduledAt, tz)).toMatchObject({ day: 15, hour: 9, minute: 30 });

    const workEnd = fromLocal(2026, 10, 14, 15.0, tz);
    const workFollowup = computeFollowupTimestamp(workEnd, tz, true);
    expect(workFollowup.nextDay).toBe(true);
    expect(localParts(workFollowup.scheduledAt, tz)).toMatchObject({ hour: 10 });
    // Work-intro reminders (+36h) are clamped into local safe hours [9, 20) like
    // every other reminder: 10:00 + 36h is 22:00 unclamped.
    const workRem = localParts(workFollowup.reminderAt, tz);
    expect(workRem.hour).toBeGreaterThanOrEqual(9);
    expect(workRem.hour).toBeLessThan(20);
  });
});

describe("encounterFollowup opt-out, quiet hours, and message caps", () => {
  test("blocks opted-out members, quiet hours, daily cap >= 3, reminder cap >= 2, and negative counts", () => {
    expect(maxFollowupDailyCap).toBe(3);
    expect(maxFollowupReminders).toBe(2);

    // Allowed when active, daytime, and strictly below both requested and hard caps
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 2, dailyCap: 3, remindersSent: 1, maxReminders: 2 })).toBe(true);

    // Hard caps clamp overly generous caller caps (e.g. dailyCap: 10 -> 3, maxReminders: 5 -> 2)
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 3, dailyCap: 10, remindersSent: 0, maxReminders: 5 })).toBe(false);
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 0, dailyCap: 10, remindersSent: 2, maxReminders: 5 })).toBe(false);

    // Tighter caller caps are also respected
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 1, dailyCap: 1, remindersSent: 0, maxReminders: 2 })).toBe(false);
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 0, dailyCap: 3, remindersSent: 1, maxReminders: 1 })).toBe(false);

    // Opt-out and quiet hours always block
    expect(evaluateFollowupSend({ optedOut: true, isQuietHours: false, dailyProactiveCount: 0, dailyCap: 3, remindersSent: 0, maxReminders: 2 })).toBe(false);
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: true, dailyProactiveCount: 0, dailyCap: 3, remindersSent: 0, maxReminders: 2 })).toBe(false);

    // Negative counts rejected
    expect(canSendFollowup(false, false, -1, 3, 0, 2)).toBe(false);
    expect(canSendFollowup(false, false, 0, 3, -1, 2)).toBe(false);

    for (const optedOut of [false, true]) {
      for (const quiet of [false, true]) {
        for (const daily of [-1, 0, 2, 3, 4]) {
          for (const dCap of [0, 1, 3, 5]) {
            for (const rem of [-1, 0, 1, 2, 3]) {
              for (const rCap of [0, 1, 2, 4]) {
                expect(lawOptedOutNeverGetsFollowup(quiet, daily, dCap, rem, rCap)).toBe(true);
                expect(lawQuietHoursNeverSendsFollowup(optedOut, daily, dCap, rem, rCap)).toBe(true);
                expect(lawDailyCapNeverExceedsThree(optedOut, quiet, daily, dCap, rem, rCap)).toBe(true);
                expect(lawRemindersNeverExceedTwo(optedOut, quiet, daily, dCap, rem, rCap)).toBe(true);
              }
            }
          }
        }
      }
    }
  });
});
