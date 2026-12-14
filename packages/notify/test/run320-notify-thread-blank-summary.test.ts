import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

describe("notify-thread-blank-summary", () => {
  test("notify-thread-blank-summary", async () => {
    const item = (summary: string) => ({ summary }) as never;
    expect(composeThreadText([item("   "), item("Plan confirmed")])).toBe("Plan confirmed");
    expect(composeThreadText([item("One"), item("Two")])).toBe("One\nTwo");
  });
});
