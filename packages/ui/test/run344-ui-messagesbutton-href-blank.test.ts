import { describe, expect, test } from "vitest";
import { MessagesButton } from "../src/components/MessagesButton.tsx";

describe("ui-messagesbutton-href-blank", () => {
  test("ui-messagesbutton-href-blank", () => {
    { expect(JSON.stringify(MessagesButton({ href: "   " }))).not.toContain("\"href\""); expect(JSON.stringify(MessagesButton({ href: "   " }))).toContain("aria-disabled"); }
    { expect(JSON.stringify(MessagesButton({ href: " sms:+15551234567 " }))).toContain("\"href\":\"sms:+15551234567\""); }
  });
});
