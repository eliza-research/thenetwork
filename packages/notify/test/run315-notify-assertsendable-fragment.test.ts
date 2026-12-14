import { describe, expect, test } from "vitest";
import { assertSendableUrl } from "../src/links.ts";

describe("notify-assertsendable-fragment", () => {
  test("notify-assertsendable-fragment", () => {
    expect(() => assertSendableUrl("https://ntwrk.party/t/T-ABC234#extra")).toThrow(/fragment/);
    expect(assertSendableUrl("https://ntwrk.party/t/T-ABC234")).toContain("ntwrk.party");
  });
});
