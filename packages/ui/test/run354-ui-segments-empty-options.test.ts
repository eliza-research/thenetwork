import { describe, expect, test } from "vitest";
import { Segments } from "../src/components/console/Segments.tsx";

describe("ui-segments-empty-options", () => {
  test("ui-segments-empty-options", () => {
    { expect(Segments({ options: [] })).toBeNull(); }
    { expect(Segments({ options: [{ value: "a", label: "A" }] })).not.toBeNull(); }
  });
});
