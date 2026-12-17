import { describe, expect, test } from "vitest";
import { classifyFailure } from "../src/blooio/client.ts";

describe("bloo-classify-quiet-hours-do-not-disturb", () => {
  test("bloo-classify-quiet-hours-do-not-disturb", () => {
    expect(classifyFailure(400, "quiet_hours_active")).toBe("await_recipient");
    expect(classifyFailure(503, "do_not_disturb_active")).toBe("await_recipient");
    expect(classifyFailure(400, "bad_request")).toBe("invalid");
    expect(classifyFailure(400, "quiet-hours-active")).toBe("await_recipient");
    expect(classifyFailure(503, "do-not-disturb-active")).toBe("await_recipient");
    expect(classifyFailure(400, "Quiet_Hours_Active")).toBe("await_recipient");
  });
});
