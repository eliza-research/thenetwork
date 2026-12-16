import { describe, expect, test } from "vitest";
import { tableHeadOf } from "../src/components/Table.tsx";

describe("ui-tablehead-padded-text", () => {
  test("ui-tablehead-padded-text", () => {
    expect(tableHeadOf("  Name  ")).toBe("Name");
    expect(tableHeadOf("Name")).toBe("Name"); expect(tableHeadOf("City")).toBe("City");
  });
});
