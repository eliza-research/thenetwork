import { describe, expect, test } from "vitest";
import { calendarAvailability } from "../src/calendar-free-busy.ts";

const now = 1_800_000_000_000;
const evidence = (busy: { start: number; end: number }[]) => ({
  observedAt: now,
  expiresAt: now + 3_600_000,
  coverage: { start: now - 3_600_000, end: now + 7_200_000 },
  busy,
});
const slot = { start: now + 600_000, end: now + 1_200_000 };

describe("calendar availability evidence", () => {
  test("an unreadable busy interval does not read as free", () => {
    expect(calendarAvailability(evidence([{ start: Number.NaN, end: Number.NaN }]), slot, now)).toBe("unknown");
    expect(calendarAvailability(evidence([{ start: slot.end, end: slot.start }]), slot, now)).toBe("unknown");
  });
  test("readable evidence still reads busy and free", () => {
    expect(calendarAvailability(evidence([{ start: slot.start, end: slot.end }]), slot, now)).toBe("busy");
    expect(calendarAvailability(evidence([]), slot, now)).toBe("free");
  });
});
