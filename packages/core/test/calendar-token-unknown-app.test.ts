import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

describe("calendar token app validation", () => {
  const base = { app: "love", oppId: "opp1", memberId: "mem1", exp: 2_000_000 };

  it("refuses to sign an app this build does not know", () => {
    expect(() => signCalendarToken({ ...base, app: "dating" as never }, "secret")).toThrow("incomplete");
  });

  it("stores a public app id as the canonical id it verifies back as", () => {
    const token = signCalendarToken({ ...base, app: "slop" as never }, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.app).toBe("love");
  });

  it("refuses a correctly signed token naming an unknown app", () => {
    const body = Buffer.from(JSON.stringify({ a: "dating", o: "opp1", m: "mem1", e: 2_000_000 }), "utf8").toString("base64url");
    const sig = createHmac("sha256", "secret").update(`cal:v1:${body}`).digest("base64url");
    expect(verifyCalendarToken(`${body}.${sig}`, "secret", 1_000_000)).toBeUndefined();
  });

  it("still signs and verifies a known app", () => {
    const token = signCalendarToken(base, "secret");
    expect(verifyCalendarToken(token, "secret", 1_000_000)?.app).toBe("love");
  });
});
