import { describe, expect, test } from "vitest";
import { NYC_STARTER_BANDIT_ARMS, NYC_STARTER_BD_DEALS, NYC_STARTER_TASKS, NYC_STARTER_VIDEO_ASSETS, NYC_STARTER_VIP_PROSPECTS } from "../src/nyc-seed.ts";

describe("NYC starter tables freeze", () => {
  test("the starter tables are frozen", () => {
    for (const table of [NYC_STARTER_TASKS, NYC_STARTER_BANDIT_ARMS, NYC_STARTER_BD_DEALS, NYC_STARTER_VIP_PROSPECTS, NYC_STARTER_VIDEO_ASSETS]) {
      expect(Object.isFrozen(table)).toBe(true);
      if (table.length) expect(Object.isFrozen(table[0])).toBe(true);
    }
    expect(() => (NYC_STARTER_BANDIT_ARMS as unknown[]).push({})).toThrow();
  });
});
