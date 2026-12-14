import { describe, expect, test } from "vitest";
import { Kpi } from "../src/components/console/Kpi.tsx";

describe("ui-kpi-delta-blank", () => {
  test("ui-kpi-delta-blank", () => {
    const out = Kpi({ label: "Proposals", value: "12", delta: { value: "   " } }); expect(JSON.stringify(out)).not.toContain("   ");
    expect(JSON.stringify(Kpi({ label: "Proposals", value: "12", delta: { value: "+14%" } }))).toContain("+14%");
  });
});
