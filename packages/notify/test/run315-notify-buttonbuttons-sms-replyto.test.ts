import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-buttonbuttons-sms-replyto", () => {
  test("notify-buttonbuttons-sms-replyto", () => {
    const b = buttonPageButtons("T-ABC234", ["claude"], "+1 212 555 0101&body=hi");
    expect(b.at(-1)?.href).toBe("sms:%2B1%20212%20555%200101%26body%3Dhi");
  });
});
