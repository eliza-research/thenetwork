import { describe, expect, test } from "vitest";
import { messagesButtonLabelOf } from "../src/components/MessagesButton.tsx";

describe("ui-messagesbutton-padded-aria-label", () => {
  test("ui-messagesbutton-padded-aria-label", () => {
    expect(messagesButtonLabelOf("  Text us  ")).toBe("Text us");
    expect(messagesButtonLabelOf("   ")).toBeUndefined(); expect(messagesButtonLabelOf(undefined)).toBeUndefined(); expect(messagesButtonLabelOf("Text us")).toBe("Text us");
  });
});
