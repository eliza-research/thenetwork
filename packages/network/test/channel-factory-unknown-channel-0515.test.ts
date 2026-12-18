import { describe, expect, test } from "vitest";
import { channelFactory } from "../service/channel-factory.ts";

const clock = { now: () => 0 };

describe("channelFactory", () => {
  test("the known channels keep their factories", () => {
    expect(channelFactory("dry-run", clock, {})).toBeUndefined();
    expect(typeof channelFactory("blooio", clock, {})).toBe("function");
    expect(typeof channelFactory("eliza_cloud", clock, {})).toBe("function");
  });

  test("an unknown channel is refused, not read as Blooio", () => {
    expect(() => channelFactory("bogus" as never, clock, {})).toThrow(/unknown send channel/);
    expect(() => channelFactory("" as never, clock, {})).toThrow(/unknown send channel/);
  });
});
