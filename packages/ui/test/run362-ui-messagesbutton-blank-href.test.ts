import { describe, expect, test } from "vitest";
import { messagesHref } from "../src/components/MessagesButton.tsx";

describe("ui-messagesbutton-blank-href", () => {
  test("ui-messagesbutton-blank-href", () => {
    expect(messagesHref("")).toBe("sms:");
    expect(messagesHref("   ")).toBe("sms:");
    expect(messagesHref(undefined)).toBe("sms:");
    expect(messagesHref(null)).toBe("sms:");
    expect(messagesHref(" sms:+1555 ")).toBe("sms:+1555");
  });
});
