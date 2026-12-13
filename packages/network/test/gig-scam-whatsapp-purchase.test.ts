import { describe, expect, test } from "vitest";
import { detectGigScam } from "../src/gigs.ts";
describe("detectGigScam off-platform forms", () => {
  test("message on whatsapp and purchase gift cards are flagged", () => {
    expect(detectGigScam("message me on WhatsApp for the job")).toBe(true);
    expect(detectGigScam("contact me via Telegram to start")).toBe(true);
    expect(detectGigScam("purchase gift cards and send the codes")).toBe(true);
    expect(detectGigScam("message me here for the job")).toBe(false);
  });
});
