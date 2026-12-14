import { describe, expect, test } from "vitest";
import { statusText } from "../src/brand/landing.ts";

describe("ui-statustext-unknown", () => {
  test("ui-statustext-unknown", () => {
    expect(statusText("SomethingNew" as never, "ChatGPT" as never, { joinMessage: "JOIN", textLine: "+12125550147" })).toBe("");
  });
});
