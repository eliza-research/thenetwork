import { describe, expect, test } from "vitest";
import { BlockedStep } from "../src/components/BlockedStep.tsx";

describe("ui-blockedstep-blank-message", () => {
  test("ui-blockedstep-blank-message", () => {
    const out = JSON.stringify(BlockedStep({ reason: "InviteOnly", messages: { InviteOnly: "  " }, homeLabel: " ", homeHref: " " })); expect(out).toContain("Back home"); expect(out).not.toContain("\"  \"");
    expect(JSON.stringify(BlockedStep({ reason: "InviteOnly", homeLabel: "Back to slop.date" }))).toContain("Back to slop.date");
  });
});
