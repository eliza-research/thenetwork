import { describe, expect, test } from "vitest";
import { normalizedAlertVariant } from "../src/components/Alert.tsx";

describe("ui-alert-error-success-variant", () => {
  test("ui-alert-error-success-variant", () => {
    expect(normalizedAlertVariant("error")).toBe("destructive");
    expect(normalizedAlertVariant("success")).toBe("ok");
    expect(normalizedAlertVariant("warning")).toBe("warn");
    expect(normalizedAlertVariant("info")).toBe("info");
    expect(normalizedAlertVariant(undefined)).toBeUndefined();
  });
});
