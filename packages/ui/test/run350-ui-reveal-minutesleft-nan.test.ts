import { describe, expect, test } from "vitest";
import { RevealControl } from "../src/components/console/RevealControl.tsx";

describe("ui-reveal-minutesleft-nan", () => {
  test("ui-reveal-minutesleft-nan", () => {
    { expect(JSON.stringify(RevealControl({ ...{ reveal: { phase: "RevealGranted", reasonReady: true, minutes: 5 } as never, canStart: false, canSubmit: false, reason: "", onReasonChange: () => {}, onMinutesChange: () => {}, onStart: () => {}, onSubmit: () => {}, onCancel: () => {}, onEnd: () => {} }, minutesLeft: NaN }))).not.toContain("NaN"); }
    { expect(JSON.stringify(RevealControl({ ...{ reveal: { phase: "RevealGranted", reasonReady: true, minutes: 5 } as never, canStart: false, canSubmit: false, reason: "", onReasonChange: () => {}, onMinutesChange: () => {}, onStart: () => {}, onSubmit: () => {}, onCancel: () => {}, onEnd: () => {} }, minutesLeft: 2.2 }))).toContain("3m left"); expect(JSON.stringify(RevealControl({ ...{ reveal: { phase: "RevealGranted", reasonReady: true, minutes: 5 } as never, canStart: false, canSubmit: false, reason: "", onReasonChange: () => {}, onMinutesChange: () => {}, onStart: () => {}, onSubmit: () => {}, onCancel: () => {}, onEnd: () => {} }, minutesLeft: 0 }))).toContain("expired"); }
  });
});
