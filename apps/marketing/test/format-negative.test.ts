import { describe, expect, test } from "vitest";
import { formatDurationMs, formatUsdCents } from "../web/format.ts";

describe("negative marketing formats", () => {
  test("cents sign and duration bounds", () => {
    expect(formatUsdCents(-15000)).toBe("-$150");
    expect(formatUsdCents(15000)).toBe("$150");
    expect(formatUsdCents(-50)).toBe("-$0.50");
    expect(formatUsdCents(-0.4)).toBe("$0.00");
    expect(formatDurationMs(-5000)).toBeUndefined();
    expect(formatDurationMs(5000)).toBe("5s");
  });
});
