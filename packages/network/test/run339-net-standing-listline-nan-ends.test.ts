import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("net-standing-listline-nan-ends", () => {
  test("net-standing-listline-nan-ends", () => {
    const entry = { number: 1, ref: "INT-AAAAAAAAAAAA", kind: "want", summary: "hiking", status: "active", inProgress: false, endsAt: NaN } as never;
    expect(STANDING_COPY.listLine(entry, true)).toContain("hiking");
    expect(STANDING_COPY.listLine(entry, true)).not.toContain("ends");
    const dated = { ...(entry as object), endsAt: Date.UTC(2026, 11, 20, 12) } as never;
    expect(STANDING_COPY.listLine(dated, true)).toContain("ends Dec 20");
    const huge = { ...(entry as object), endsAt: 1e20 } as never; expect(STANDING_COPY.listLine(huge, true)).toContain("hiking"); expect(STANDING_COPY.listLine(huge, true)).not.toContain("ends");
    const proto = { ...(entry as object), status: "toString", endsAt: null } as never; expect(STANDING_COPY.listLine(proto, false)).toContain("active"); expect(STANDING_COPY.listLine(proto, false)).not.toContain("function");
  });
});
