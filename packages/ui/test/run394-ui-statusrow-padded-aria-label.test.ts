import { describe, expect, test } from "vitest";
import { StatusRow, statusRowLabelOf } from "../src/components/console/StatusRow.tsx";

describe("ui-statusrow-padded-aria-label", () => {
  test("ui-statusrow-padded-aria-label", () => {
    expect(statusRowLabelOf("  Panel status  ")).toBe("Panel status");
    expect(statusRowLabelOf("   ")).toBeUndefined(); expect(statusRowLabelOf(undefined)).toBeUndefined(); expect(statusRowLabelOf("Panel status")).toBe("Panel status");
    expect((StatusRow({ view: "PanelRows", "aria-label": "  Panel rows  ", children: "rows" }) as { props: { "aria-label"?: string; role?: string } }).props["aria-label"]).toBe("Panel rows");
    expect((StatusRow({ view: "PanelRows", "aria-label": "  Panel rows  ", children: "rows" }) as { props: { "aria-label"?: string; role?: string } }).props.role).toBe("region");
    expect((StatusRow({ view: "PanelRows", children: "rows" }) as { props: { children?: string } }).props.children).toBe("rows");
  });
});
