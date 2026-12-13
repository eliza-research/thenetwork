import { describe, expect, it } from "vitest";
import { classifyFailure, toStatus, toTransport } from "../src/blooio/client.ts";
describe("blooio wire value normalisation", () => {
  it("reads padded, capitalised values as the known value", () => {
    expect(toTransport(" iMessage ")).toBe("imessage");
    expect(toStatus("Delivered")).toBe("delivered");
    expect(classifyFailure(400, " Conversation_Awaiting_Reply ")).toBe("await_recipient");
    expect(toTransport("carrier-pigeon")).toBeUndefined();
  });
});
