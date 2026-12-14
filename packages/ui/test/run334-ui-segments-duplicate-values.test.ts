import { describe, expect, test } from "vitest";
import { Segments } from "../src/components/console/Segments.tsx";

describe("ui-segments-duplicate-values", () => {
  test("ui-segments-duplicate-values", () => {
    const out = Segments({ options: [{ value: "a", label: "A" }, { value: "a", label: "Again" }, { value: "b", label: "B" }] }); const kids = (out as { props: { children: { props: { value: string } }[] } }).props.children; expect(kids).toHaveLength(2); expect(kids.map((kid) => kid.props.value)).toEqual(["a", "b"]);
    { const out = Segments({ options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }); expect((out as { props: { children: unknown[] } }).props.children).toHaveLength(2); }
  });
});
