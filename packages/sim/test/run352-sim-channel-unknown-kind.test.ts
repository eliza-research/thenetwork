import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";
import { SimClock } from "@thenetwork/core";

describe("sim-channel-unknown-kind", () => {
  test("sim-channel-unknown-kind", () => {
    { const ch = new SimChannel(new SimClock(0)); ch.register("m1" as never, "carrier-pigeon" as never); expect(ch.send("m1" as never, "hi").channel).toBe("imessage"); }
    { const ch = new SimChannel(new SimClock(0)); ch.register("m1" as never, "sms"); expect(ch.send("m1" as never, "hi").channel).toBe("sms"); }
  });
});
