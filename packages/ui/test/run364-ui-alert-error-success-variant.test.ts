import { describe, expect, test } from "vitest";
import { normalizedAlertVariant } from "../src/components/Alert.tsx";

describe("ui-alert-error-success-variant", () => {
  test("ui-alert-error-success-variant", () => {
    expect(normalizedAlertVariant("error")).toBe("destructive");
    expect(normalizedAlertVariant("success")).toBe("ok");
    expect(normalizedAlertVariant("warning")).toBe("warn");
    expect(normalizedAlertVariant("info")).toBe("info");
    expect(normalizedAlertVariant(undefined)).toBeUndefined();
    expect(normalizedAlertVariant(" error ")).toBe("destructive");
    expect(normalizedAlertVariant("ERROR")).toBe("destructive");
    expect(normalizedAlertVariant(" Success ")).toBe("ok");
    expect(normalizedAlertVariant(" WARN ")).toBe("warn");
    expect(normalizedAlertVariant("bogus")).toBeUndefined();
  });
});
