import { describe, expect, test } from "vitest";
import { formatMicrosUsd, formatUsdCents } from "../web/format.ts";

describe("money format negatives", () => {
  test("negative amounts use the same precision as positive ones", () => {
    expect(formatMicrosUsd(-1_000_000)).toBe("$-1.00");
    expect(formatMicrosUsd(1_000_000)).toBe("$1.00");
    expect(formatMicrosUsd(-100)).toBe("$-0.0001");
    expect(formatUsdCents(0)).toBe("$0.00");
    expect(formatUsdCents(-1)).toBe("$-0.01");
    expect(formatUsdCents(12345)).toBe("$123.45");
  });
});
