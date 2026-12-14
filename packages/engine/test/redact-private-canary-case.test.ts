import { describe, expect, it } from "vitest";
import { redactPrivate } from "../src/judgeCommon.ts";

describe("redactPrivate canary case", () => {
  it("redacts a canary token in any case", () => {
    expect(redactPrivate("note QX-4821-ORCHID end")).toBe("note [redacted] end");
    expect(redactPrivate("note qx-4821-orchid end")).toBe("note [redacted] end");
    expect(redactPrivate("note Qx-4821-Orchid end")).toBe("note [redacted] end");
    expect(redactPrivate("note qx-4821 end")).toBe("note qx-4821 end");
  });
});
