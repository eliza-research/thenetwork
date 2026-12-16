import { describe, expect, test } from "vitest";
import { alertMessageOf } from "../src/components/Alert.tsx";

describe("ui-alert-padded-message", () => {
  test("ui-alert-padded-message", () => {
    expect(alertMessageOf("  Saved  ")).toBe("Saved");
    expect(alertMessageOf("Saved")).toBe("Saved"); expect(alertMessageOf("Sent")).toBe("Sent");
  });
});
