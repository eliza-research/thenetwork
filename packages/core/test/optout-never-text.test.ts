import { describe, expect, it } from "vitest";
import { parseOptOut } from "../src/replies.ts";

describe("parseOptOut never-text phrasing", () => {
  it("reads never text/message me as a likely opt-out", () => {
    expect(parseOptOut("never text me again").match).toBe("likely");
    expect(parseOptOut("Never message me.").match).toBe("likely");
    expect(parseOptOut("don't text me again").match).toBe("likely");
  });
  it("keeps a clock-bounded never-text as no opt-out", () => {
    expect(parseOptOut("never text me after 9pm").match).toBe("none");
  });
});
