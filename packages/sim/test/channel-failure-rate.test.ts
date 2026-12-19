import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SimChannel } from "../src/channel.ts";

test("a channel failure rate outside 0 to 1 is refused, not read as never or always", () => {
  const clock = new SimClock(Date.UTC(2026, 9, 5));
  for (const failureRate of [Number.NaN, -0.5, 2, Number.POSITIVE_INFINITY]) {
    expect(() => new SimChannel(clock, { failureRate }), String(failureRate))
      .toThrow("channel failure rate must be a finite number between 0 and 1.");
  }
  for (const failureRate of [undefined, 0, 0.5, 1]) {
    expect(() => new SimChannel(clock, { failureRate })).not.toThrow();
  }
});
