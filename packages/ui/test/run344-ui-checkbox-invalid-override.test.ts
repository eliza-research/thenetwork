import { describe, expect, test } from "vitest";
import { Checkbox } from "../src/components/Checkbox.tsx";

describe("ui-checkbox-invalid-override", () => {
  test("ui-checkbox-invalid-override", () => {
    { expect(JSON.stringify(Checkbox({ invalid: true, "aria-invalid": false }))).toContain("\"aria-invalid\":true"); }
    { expect(JSON.stringify(Checkbox({ "aria-invalid": true }))).toContain("\"aria-invalid\":true"); expect(JSON.stringify(Checkbox({}))).not.toContain("aria-invalid"); }
  });
});
