import { describe, expect, test } from "vitest";
import { AimdController } from "../src/pacing/aimd.ts"; import { SimClock } from "../src/clock.ts";

describe("core-aimd-nan-config", () => {
  test("core-aimd-nan-config", () => {
    const c = new AimdController({ clock: new SimClock(0), config: { maxConcurrency: NaN, minConcurrency: NaN } });
    expect(c.snapshot().concurrency).toBe(1);
    expect(c.canDispatch().allowed).toBe(true);
  });
});
