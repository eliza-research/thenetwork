import { describe, expect, test } from "vitest";
import { messagesHrefOf } from "../src/components/MessagesButton.tsx";

describe("ui-messagesbutton-padded-href", () => {
  test("ui-messagesbutton-padded-href", () => {
    expect(messagesHrefOf("  sms:+12125550100  ")).toBe("sms:+12125550100");
    expect(messagesHrefOf("   ")).toBe("#"); expect(messagesHrefOf("sms:+12125550100")).toBe("sms:+12125550100");
  });
});
