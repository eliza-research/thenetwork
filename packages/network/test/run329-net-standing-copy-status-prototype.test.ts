import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("net-standing-copy-status-prototype", () => {
  test("net-standing-copy-status-prototype", () => {
    const line = STANDING_COPY.listLine({ number: 1, summary: "run club", status: "constructor", inProgress: false, endsAt: null, ref: "INT-ABCD" } as never, false); expect(line).toContain("constructor"); expect(line).not.toContain("function");
    const ok = STANDING_COPY.listLine({ number: 1, summary: "run club", status: "waiting_on_you", inProgress: false, endsAt: null, ref: "INT-ABCD" } as never, false); expect(ok).toContain("waiting on you");
  });
});
