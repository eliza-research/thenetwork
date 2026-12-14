import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

describe("notify-compose-bidi-controls", () => {
  test("notify-compose-bidi-controls", () => {
    const item = (summary: string) => ({ summary }) as never;
    expect(composeThreadText([item("Plan \u202econfirmed\u202c")])).toBe("Plan confirmed");
    expect(composeThreadText([item("Plan confirmed")])).toBe("Plan confirmed");
  });
});
