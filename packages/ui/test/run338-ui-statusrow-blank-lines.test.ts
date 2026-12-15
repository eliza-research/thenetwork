import { describe, expect, test } from "vitest";
import { StatusRow } from "../src/components/console/StatusRow.tsx";

describe("ui-statusrow-blank-lines", () => {
  test("ui-statusrow-blank-lines", () => {
    expect(JSON.stringify(StatusRow({ view: "PanelFailed", error: "   " }))).toContain("The read failed."); expect(JSON.stringify(StatusRow({ view: "PanelEmpty" as never, empty: "  " }))).toContain("Nothing to show.");
    expect(JSON.stringify(StatusRow({ view: "PanelFailed", error: "Boom" }))).toContain("Boom");
  });
});
