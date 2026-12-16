import { describe, expect, test } from "vitest";
import { tableCellOf } from "../src/components/Table.tsx";

describe("ui-tablecell-padded-text", () => {
  test("ui-tablecell-padded-text", () => {
    expect(tableCellOf("  Members  ")).toBe("Members");
    expect(tableCellOf("Members")).toBe("Members"); expect(tableCellOf("Cases")).toBe("Cases");
  });
});
