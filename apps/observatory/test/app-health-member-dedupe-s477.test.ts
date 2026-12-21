import { describe, expect, test } from "vitest";
import { appHealth } from "../src/health.ts";

describe("appHealth members", () => {
  test("the same member listed twice counts once on the app health line", () => {
    const m = { id: "m1", joined: true, declined: false };
    const st = { clock: { now: 0 }, stats: { alerts: [] }, opportunities: [], members: [m, { ...m }, { id: "m2", joined: true, declined: false }], env: { mode: "game" } };
    expect(appHealth("ntwrk" as never, st as never, 24).members).toBe(2);
  });
});
