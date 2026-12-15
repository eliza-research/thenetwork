import { describe, expect, test } from "vitest";
import { Label } from "../src/components/Label.tsx";

describe("ui-label-blank-children", () => {
  test("ui-label-blank-children", () => {
    { expect(Label({ children: "  " })).toBeNull(); expect(Label({})).toBeNull(); }
    { expect(JSON.stringify(Label({ children: "Email" }))).toContain("Email"); }
  });
});
