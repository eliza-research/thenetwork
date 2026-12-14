import { describe, expect, test } from "vitest";
import { detectScamSignals } from "../src/browser-agent.ts";

describe("detectScamSignals separator spellings", () => {
  test("hyphen, underscore, fullwidth and zero-width spellings signal", () => {
    expect(detectScamSignals("please wire-transfer the deposit")).toContain("advance_fee_deposit");
    expect(detectScamSignals("WESTERN_UNION only")).toContain("advance_fee_deposit");
    expect(detectScamSignals("\uFF57\uFF49\uFF52\uFF45 \uFF54\uFF52\uFF41\uFF4E\uFF53\uFF46\uFF45\uFF52")).toContain("advance_fee_deposit");
    expect(detectScamSignals("deposit\u200B first, then we meet")).toContain("advance_fee_deposit");
    expect(detectScamSignals("crypto-doubling scheme, guaranteed")).toContain("crypto_whatsapp_scam");
  });

  test("ordinary text and the plain spelling keep their reading", () => {
    expect(detectScamSignals("we can split the check at dinner")).toEqual([]);
    expect(detectScamSignals("a wire transfer to the venue")).toContain("advance_fee_deposit");
    expect(detectScamSignals("see bit.ly/vip-paid now")).toContain("external_paid_promo");
    expect(detectScamSignals("see bit.ly/vip paid now")).toContain("external_paid_promo");
  });
});
