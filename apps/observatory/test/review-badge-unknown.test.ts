import { describe, expect, test } from "vitest";
import { eventBadge } from "../web/ui.tsx";
import type { SystemEvent } from "../src/types.ts";

const badge = (decision?: string) => eventBadge({
  t: 0, type: "review_decision", text: "review", ...(decision === undefined ? {} : { detail: { decision } }),
} as SystemEvent);

describe("eventBadge review decisions", () => {
  test("only a known approval is labelled approved", () => {
    expect(badge("approve")).toEqual({ tone: "ok", label: "approved" });
    expect(badge("reject")).toEqual({ tone: "destructive", label: "rejected" });
    expect(badge("reroll")).toEqual({ tone: "warn", label: "re-rolled" });
    expect(badge()).toEqual({ tone: "neutral", label: "review decision" });
    expect(badge("deferred")).toEqual({ tone: "neutral", label: "review decision" });
  });
});
