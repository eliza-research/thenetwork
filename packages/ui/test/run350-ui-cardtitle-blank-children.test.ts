import { describe, expect, test } from "vitest";
import { CardTitle } from "../src/components/Card.tsx";

describe("ui-cardtitle-blank-children", () => {
  test("ui-cardtitle-blank-children", () => {
    { expect(CardTitle({ children: "   " })).toBeNull(); }
    { expect(JSON.stringify(CardTitle({ children: "Members" }))).toContain("Members"); }
  });
});
