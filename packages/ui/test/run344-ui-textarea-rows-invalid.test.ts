import { describe, expect, test } from "vitest";
import { Textarea } from "../src/components/Textarea.tsx";

describe("ui-textarea-rows-invalid", () => {
  test("ui-textarea-rows-invalid", () => {
    { expect(JSON.stringify(Textarea({ rows: 0 }))).toContain("\"rows\":2"); expect(JSON.stringify(Textarea({ rows: Number.NaN }))).toContain("\"rows\":2"); expect(JSON.stringify(Textarea({ rows: 4.9 }))).toContain("\"rows\":4"); }
    { expect(JSON.stringify(Textarea({ rows: 5 }))).toContain("\"rows\":5"); expect(JSON.stringify(Textarea({}))).not.toContain("\"rows\""); }
    { expect(JSON.stringify(Textarea({ invalid: true, "aria-invalid": false }))).toContain("\"aria-invalid\":true"); }
  });
});
