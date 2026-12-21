import { describe, expect, test } from "vitest";
import { appHealth } from "../src/health.ts";

describe("appHealth review backlog", () => {
  test("the same in-review opportunity listed twice counts once in the backlog", () => {
    const o = { id: "o1", state: "IN_REVIEW", source: "engine", review: { queuedAt: 0 } };
    const st = { clock: { now: 0 }, stats: { alerts: [] }, opportunities: [o, { ...o }, { id: "o2", state: "IN_REVIEW", source: "engine", review: { queuedAt: 0 } }], members: [], env: { mode: "game" } };
    expect(appHealth("ntwrk" as never, st as never, 24).reviewBacklog).toBe(2);
  });
});
