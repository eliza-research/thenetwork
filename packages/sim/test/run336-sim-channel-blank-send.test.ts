import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-blank-send", () => {
  test("sim-channel-blank-send", () => {
    const ch = new SimChannel({ now: () => 0 }); expect(() => ch.send("m1", "  ")).toThrow(/recipient and a body/); expect(() => ch.send(" ", "hi")).toThrow(/recipient and a body/); expect(ch.all()).toEqual([]);
    const m = ch.send("m1", "hello"); expect(m.status).toBe("delivered"); expect(ch.all()).toHaveLength(1);
  });
});
