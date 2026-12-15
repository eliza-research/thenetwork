import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-kind-case", () => {
  test("sim-channel-kind-case", () => {
    { const ch = new SimChannel({ now: () => 0 } as never); ch.register("m1" as never, " SMS " as never); expect(ch.send("m1" as never, "hi").channel).toBe("sms"); }
    { const ch = new SimChannel({ now: () => 0 } as never); ch.register("m1" as never); expect(ch.send("m1" as never, "hi").channel).toBe("imessage"); }
  });
});
