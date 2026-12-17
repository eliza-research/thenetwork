import { describe, expect, test } from "vitest";
import { fieldIdOf } from "../src/components/Field.tsx";

describe("ui-field-padded-blank-control-id", () => {
  test("ui-field-padded-blank-control-id", () => {
    expect(fieldIdOf("  email  ", "gen-1")).toBe("email");
    expect(fieldIdOf("   ", "gen-1")).toBe("gen-1"); expect(fieldIdOf(undefined, "gen-1")).toBe("gen-1"); expect(fieldIdOf("email", "gen-1")).toBe("email");
  });
});
