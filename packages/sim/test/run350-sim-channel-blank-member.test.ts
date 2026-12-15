import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-blank-member", () => {
  test("sim-channel-blank-member", () => {
    { const ch = new SimChannel({ now: () => 1000 } as never); expect(() => ch.send("   " as never, "hi")).toThrow(/member id is required/); expect(() => ch.receive("" as never, "hi")).toThrow(/member id is required/); expect(ch.all()).toHaveLength(0); }
    { const ch = new SimChannel({ now: () => 1000 } as never); expect(ch.send("m1" as never, "hi").status).toBe("delivered"); expect(ch.receive("m1" as never, "hello").memberId).toBe("m1"); }
  });
});
