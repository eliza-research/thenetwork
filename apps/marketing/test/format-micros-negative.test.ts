import { describe, expect, test } from "vitest";
import { formatMicrosUsd } from "../web/format.ts";

describe("formatMicrosUsd negative amounts", () => {
  test("negative half dollar matches positive precision", () => {
    expect(formatMicrosUsd(-500_000)).toBe("$-0.5000");
    expect(formatMicrosUsd(500_000)).toBe("$0.5000");
    expect(formatMicrosUsd(-2_000_000)).toBe("$-2.00");
    expect(formatMicrosUsd(0)).toBe("$0.00");
  });
});
