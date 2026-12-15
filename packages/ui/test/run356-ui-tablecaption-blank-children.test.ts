import { describe, expect, test } from "vitest";
import { TableCaption } from "../src/components/Table.tsx";

describe("ui-tablecaption-blank-children", () => {
  test("ui-tablecaption-blank-children", () => {
    { expect(TableCaption({ children: "  " })).toBeNull(); expect(TableCaption({})).toBeNull(); }
    { expect(JSON.stringify(TableCaption({ children: "Members" }))).toContain("Members"); }
  });
});
