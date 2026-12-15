import { describe, expect, test } from "vitest";
import { Spinner } from "../src/components/Spinner.tsx";

describe("ui-spinner-blank-label", () => {
  test("ui-spinner-blank-label", () => {
    expect(JSON.stringify(Spinner({ label: "   " }))).toContain("Loading"); expect(JSON.stringify(Spinner({ label: "" }))).toContain("Loading");
    expect(JSON.stringify(Spinner({ label: "Saving" }))).toContain("Saving");
  });
});
