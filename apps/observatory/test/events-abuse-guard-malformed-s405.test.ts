import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (type: string, payload: unknown) => ({ type, at: 0, payload }) as never;

describe("abuse and guard-blocked event lines", () => {
  test("a non-array kinds/reasons payload does not throw", () => {
    expect(describeEvent(row("abuse", { kinds: "harassment" })).text).toBe("Abuse handled: ?");
    expect(describeEvent(row("guard_blocked", { kind: "message", reasons: "phone_number" })).text)
      .toContain("(leak)");
  });
  test("readable entries still render, malformed ones are dropped", () => {
    expect(describeEvent(row("abuse", { kinds: ["sexual_harassment", {}, null] })).text)
      .toBe("Abuse handled: sexual harassment");
    const guard = describeEvent(row("guard_blocked", { kind: "message", reasons: ["phone_number", 42] }));
    expect(guard.text).toContain("(phone_number)");
    expect(guard.detail?.reasons).toBe("phone_number");
  });
});
