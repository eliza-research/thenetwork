import { describe, expect, test } from "vitest";
import { statusRowErrorOf } from "../src/components/console/StatusRow.tsx";

describe("ui-statusrow-padded-error", () => {
  test("ui-statusrow-padded-error", () => {
    expect(statusRowErrorOf("  Read failed  ")).toBe("Read failed");
    expect(statusRowErrorOf("Read failed")).toBe("Read failed"); expect(statusRowErrorOf("   ")).toBe("The read failed."); expect(statusRowErrorOf(undefined)).toBe("The read failed.");
  });
});
