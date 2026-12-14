import { describe, expect, test } from "vitest";
import { reliabilityEvidenceMoreRestrictive } from "../src/member-reliability.ts";

describe("network-reliability-restrictive-nan-completed", () => {
  test("network-reliability-restrictive-nan-completed", () => {
    expect(reliabilityEvidenceMoreRestrictive({ strikes: 2, completedSinceLastNoShow: NaN, provisionalNoShow: true } as never, { strikes: 2, completedSinceLastNoShow: 0 } as never)).toBe(true);
    expect(reliabilityEvidenceMoreRestrictive({ strikes: 2, completedSinceLastNoShow: 0 } as never, { strikes: 2, completedSinceLastNoShow: 0 } as never)).toBe(false);
  });
});
