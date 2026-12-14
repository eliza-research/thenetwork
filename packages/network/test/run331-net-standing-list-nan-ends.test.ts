import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("net-standing-list-nan-ends", () => {
  test("net-standing-list-nan-ends", () => {
    const line = STANDING_COPY.listLine({ number: 1, summary: "chess", status: "active", inProgress: false, endsAt: Number.NaN, ref: "INT-ABCD" } as never, true); expect(line).toContain("ends soon");
    const line2 = STANDING_COPY.listLine({ number: 1, summary: "chess", status: "active", inProgress: false, endsAt: Date.UTC(2026, 0, 2, 12), ref: "INT-ABCD" } as never, true); expect(line2).toContain("ends Jan 2");
  });
});
