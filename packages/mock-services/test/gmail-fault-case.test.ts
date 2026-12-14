import { describe, expect, test } from "vitest";
import { setGmailWebFault } from "../src/services/gmail-web.ts";

const ctx = () => ({ state: { gmailWeb: { fault: "none" } } }) as never;

describe("setGmailWebFault spellings", () => {
  test("capitalised, hyphenated and spaced fault names set the fault they name", () => {
    const c = ctx();
    expect(setGmailWebFault(c, "CAPTCHA")).toBe("captcha");
    expect(setGmailWebFault(c, "session-expired")).toBe("session_expired");
    expect(setGmailWebFault(c, " Account Mismatch ")).toBe("account_mismatch");
    expect(setGmailWebFault(c, "captcha")).toBe("captcha");
  });

  test("an unknown fault still clears to none", () => {
    const c = ctx();
    expect(setGmailWebFault(c, "captcha")).toBe("captcha");
    expect(setGmailWebFault(c, "meltdown")).toBe("none");
    expect(setGmailWebFault(c, "none")).toBe("none");
  });
});
