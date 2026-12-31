// learnSendProfile keeps minOpenHours of open time before quiet hours,
// including fractional quiet starts such as 19:30.
import { describe, expect, test } from "vitest";
import { learnSendProfile } from "../src/attention.ts";

const TZ = "America/New_York";
const NOW = Date.UTC(2026, 0, 19, 17, 0); // Mon 12:00 EST

// 10 recent weekday replies at 18:00 local, so the evening slot (send 17) wins.
const replies: number[] = [];
for (let d = 1; replies.length < 10; d++) {
  const t = Date.UTC(2026, 0, 19 - d, 23, 0); // 18:00 EST
  const wd = new Date(t).getUTCDay();
  if (wd !== 0 && wd !== 6) replies.push(t);
}

describe("learnSendProfile fractional quiet start", () => {
  test("quiet start 20:00 leaves exactly minOpenHours, evening slot is learned", () => {
    const p = learnSendProfile(replies, TZ, NOW, [20, 9]);
    expect(p.weekday).toBe(17);
    expect(p.learned.weekday).toBe(true);
  });

  test("quiet start 19:30 leaves 2.5 open hours, evening slot is not learned", () => {
    const p = learnSendProfile(replies, TZ, NOW, [19.5, 9]);
    expect(p.weekday).not.toBe(17);
    expect(p.learned.weekday).toBe(false);
  });

  test("quiet start 19:59:30 leaves under minOpenHours, evening slot is not learned", () => {
    const p = learnSendProfile(replies, TZ, NOW, [19 + 59.5 / 60, 9]);
    expect(p.weekday).not.toBe(17);
    expect(p.learned.weekday).toBe(false);
  });

  test("quiet start 19:00 leaves 2 open hours, evening slot is not learned", () => {
    const p = learnSendProfile(replies, TZ, NOW, [19, 9]);
    expect(p.weekday).not.toBe(17);
    expect(p.learned.weekday).toBe(false);
  });
});
