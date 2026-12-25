import { describe, expect, test } from "vitest";
import { dailyRoomName } from "../service/work-comms.ts";

describe("dailyRoomName", () => {
  test("opportunities whose ids slug to the same text get different rooms", () => {
    const punctuated = dailyRoomName("opp:daily/1");
    const plain = dailyRoomName("opp-daily-1");
    expect(punctuated).not.toBe(plain);
    expect(plain).toBe("ntwrk-opp-daily-1");
    for (const name of [punctuated, plain]) {
      expect(name.length).toBeLessThanOrEqual(41);
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,41}$/);
    }
  });

  test("punctuation-only ids do not all share one room", () => {
    expect(dailyRoomName("///")).not.toBe(dailyRoomName("..."));
    expect(dailyRoomName("///")).not.toBe("ntwrk-room");
  });

  test("a clean short id keeps its direct room name", () => {
    expect(dailyRoomName("opp-1")).toBe("ntwrk-opp-1");
  });
});
