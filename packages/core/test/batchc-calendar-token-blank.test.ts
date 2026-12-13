import { describe, expect, it } from "vitest";
import { signCalendarToken, verifyCalendarToken } from "../src/runtime/calendar-token.ts";

const payload = { app: "ntwrk", oppId: "opp-1", memberId: "m-1", exp: 4_102_444_800 };

describe("calendar token blank secret and payload", () => {
  it("refuses to sign with a whitespace-only secret or blank payload fields", () => {
    expect(() => signCalendarToken(payload, "   ")).toThrow();
    expect(() => signCalendarToken({ ...payload, app: " " }, "s3cret")).toThrow();
    expect(() => signCalendarToken({ ...payload, memberId: "  " }, "s3cret")).toThrow();
  });
  it("treats missing runtime values as absent instead of throwing TypeError", () => {
    const missing = undefined as unknown as string;
    expect(() => signCalendarToken(payload, missing)).toThrow("Calendar token signing secret is required");
    expect(() => signCalendarToken({ ...payload, app: missing }, "s3cret")).toThrow(
      "Calendar token payload is incomplete",
    );
    const token = signCalendarToken(payload, "s3cret");
    expect(verifyCalendarToken(token, missing, 1_700_000_000)).toBeUndefined();
    expect(verifyCalendarToken(missing, "s3cret", 1_700_000_000)).toBeUndefined();
  });
  it("refuses to verify under a whitespace-only secret", () => {
    const token = signCalendarToken(payload, "s3cret");
    expect(verifyCalendarToken(token, "   ", 1_700_000_000)).toBeUndefined();
    expect(verifyCalendarToken(token, "s3cret", 1_700_000_000)?.memberId).toBe("m-1");
  });
});
