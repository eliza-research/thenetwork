import { describe, expect, test } from "vitest";
import { SimChannel } from "../src/channel.ts";

describe("sim-channel-log-copies", () => {
  test("sim-channel-log-copies", () => {
    const ch = new SimChannel({ now: () => 1000 } as never);
    ch.send("a" as never, "hi");
    const copy = ch.messagesFor("a" as never);
    copy[0]!.body = "rewritten";
    expect(ch.messagesFor("a" as never)[0]?.body).toBe("hi");
    expect(ch.all()[0]?.body).toBe("hi");
  });
});
