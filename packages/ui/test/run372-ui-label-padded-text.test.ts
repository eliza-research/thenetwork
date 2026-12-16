import { describe, expect, test } from "vitest";
import { labelTextOf } from "../src/components/Label.tsx";

describe("ui-label-padded-text", () => {
  test("ui-label-padded-text", () => {
    expect(labelTextOf("  Email  ")).toBe("Email");
    expect(labelTextOf("Email")).toBe("Email"); expect(labelTextOf("Phone")).toBe("Phone");
  });
});
