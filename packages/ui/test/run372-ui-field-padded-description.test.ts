import { describe, expect, test } from "vitest";
import { fieldDescriptionOf } from "../src/components/Field.tsx";

describe("ui-field-padded-description", () => {
  test("ui-field-padded-description", () => {
    expect(fieldDescriptionOf("  We text this number  ")).toBe("We text this number");
    expect(fieldDescriptionOf("We text this number")).toBe("We text this number"); expect(fieldDescriptionOf("Optional")).toBe("Optional");
  });
});
