// learnSendProfile must never fall back to a send hour inside the member's quiet hours.
import { describe, expect, test } from "vitest";
import { inMemberQuietHours, inSendWindow, learnSendProfile, type MemberAttention } from "../src/attention.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0); // a Monday

function usableHours(quietHours: [number, number]): number[] {
  const prof = learnSendProfile([], "UTC", NOW, quietHours);
  const m = {
    memberId: "mem_test", age: 30, tz: "UTC", quietHours,
    prefs: { mode: "digest", digestDays: [0, 1, 2, 3, 4, 5, 6], digestHour: 12, sendHours: { weekday: prof.weekday, weekend: prof.weekend } },
  } as unknown as MemberAttention;
  return Array.from({ length: 24 }, (_, h) => h)
    .filter(h => { const t = Date.UTC(2026, 11, 14, h, 0); return inSendWindow(m, t) && !inMemberQuietHours(m, t); });
}

describe("learnSendProfile quiet-hours fallback", () => {
  test("daytime-quiet member (08:00-20:00) gets the quiet-hours end, not noon inside quiet hours", () => {
    const prof = learnSendProfile([], "UTC", NOW, [8, 20]);
    expect(prof.weekday).toBe(20);
    expect(prof.weekend).toBe(20);
    expect(usableHours([8, 20]).length).toBeGreaterThan(0);
  });

  test("evening replies cannot rescue a daytime-quiet member into a quiet send hour", () => {
    const replies = Array.from({ length: 10 }, (_, i) => Date.UTC(2026, 11, 7 + i, 20, 0));
    const prof = learnSendProfile(replies, "UTC", NOW, [8, 20]);
    expect(prof.weekday).toBe(20);
    expect(prof.weekend).toBe(20);
  });

  test("ordinary overnight quiet hours keep the default hour", () => {
    const prof = learnSendProfile([], "UTC", NOW, [22, 8]);
    expect(prof.weekday).toBe(12);
    expect(prof.weekend).toBe(12);
  });

  test("a usable configured slot still wins over the quiet-hours end", () => {
    const prof = learnSendProfile([], "UTC", NOW, [11, 14]);
    expect(prof.weekday).toBe(15);
    expect(prof.weekend).toBe(15);
  });
});
