import { describe, expect, test } from "vitest";
import { StatusRow } from "../src/components/console/StatusRow.tsx";

describe("ui-statusrow-blank-error", () => {
  test("ui-statusrow-blank-error", () => {
    expect(JSON.stringify(StatusRow({ view: "PanelFailed", error: "   " }))).toContain("The read failed.");
    expect(JSON.stringify(StatusRow({ view: "PanelFailed", error: "Boom" }))).toContain("Boom");
  });
});
