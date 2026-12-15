import { describe, expect, test } from "vitest";
import { Alert } from "../src/components/Alert.tsx";

describe("ui-alert-blank-children", () => {
  test("ui-alert-blank-children", () => {
    { expect(Alert({ variant: "warn", children: "   " })).toBeNull(); expect(Alert({ children: "" })).toBeNull(); }
    { expect(JSON.stringify(Alert({ variant: "warn", children: "Check your number" }))).toContain("Check your number"); }
  });
});
