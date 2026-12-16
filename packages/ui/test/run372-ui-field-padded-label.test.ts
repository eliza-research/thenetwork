import { describe, expect, test } from "vitest";
import { fieldLabelOf } from "../src/components/Field.tsx";

describe("ui-field-padded-label", () => {
  test("ui-field-padded-label", () => {
    expect(fieldLabelOf("  Email  ")).toBe("Email");
    expect(fieldLabelOf("Email")).toBe("Email"); expect(fieldLabelOf("Phone")).toBe("Phone");
  });
});
