import { describe, expect, test } from "vitest";
import { Input } from "../src/components/Input.tsx";

describe("ui-input-invalid-override", () => {
  test("ui-input-invalid-override", () => {
    { expect(JSON.stringify(Input({ invalid: true, "aria-invalid": false }))).toContain("\"aria-invalid\":true"); }
    { expect(JSON.stringify(Input({ "aria-invalid": true }))).toContain("\"aria-invalid\":true"); expect(JSON.stringify(Input({}))).not.toContain("aria-invalid"); }
  });
});
