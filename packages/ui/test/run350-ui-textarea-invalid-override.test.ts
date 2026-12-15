import { describe, expect, test } from "vitest";
import { Textarea } from "../src/components/Textarea.tsx";

describe("ui-textarea-invalid-override", () => {
  test("ui-textarea-invalid-override", () => {
    { expect(JSON.stringify(Textarea({ invalid: true, "aria-invalid": false }))).toContain("\"aria-invalid\":true"); }
    { expect(JSON.stringify(Textarea({ "aria-invalid": true }))).toContain("\"aria-invalid\":true"); expect(JSON.stringify(Textarea({}))).not.toContain("aria-invalid"); }
  });
});
