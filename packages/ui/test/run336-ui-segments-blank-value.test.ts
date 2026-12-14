import { describe, expect, test } from "vitest";
import { Segments } from "../src/components/console/Segments.tsx";

describe("ui-segments-blank-value", () => {
  test("ui-segments-blank-value", () => {
    const out = Segments({ options: [{ value: "  ", label: "Blank" }, { value: "a", label: "A" }] }); const kids = (out as { props: { children: { props: { value: string } }[] } }).props.children; expect(kids).toHaveLength(1); expect(kids[0]!.props.value).toBe("a");
    const ok = Segments({ options: [{ value: "a", label: "A" }] }); expect((ok as { props: { children: unknown[] } }).props.children).toHaveLength(1);
  });
});
