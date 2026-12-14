import { describe, expect, test } from "vitest";
import { dailyRoomName } from "../service/work-comms.ts";

describe("dailyRoomName collisions", () => {
  test("ids that differ only in slugged characters get different rooms", () => {
    expect(dailyRoomName("opp:peon:a:b")).not.toBe(dailyRoomName("opp:peon:a-b"));
    expect(dailyRoomName("opp:peon:a/b")).not.toBe(dailyRoomName("opp:peon:a:b"));
    expect(dailyRoomName(":::")).not.toBe(dailyRoomName("///"));
  });

  test("a clean short id keeps its room and every name stays in the charset and cap", () => {
    expect(dailyRoomName("opp-ua-1")).toBe("ntwrk-opp-ua-1");
    for (const id of ["opp:peon:a:b", ":::", "opp:peon:very-long-opportunity-identifier-that-exceeds-forty-one-characters-a"]) {
      expect(dailyRoomName(id)).toMatch(/^[A-Za-z0-9_-]{1,41}$/);
    }
  });
});
