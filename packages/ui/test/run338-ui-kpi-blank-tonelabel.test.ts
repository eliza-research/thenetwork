import { describe, expect, test } from "vitest";
import { Kpi } from "../src/components/console/Kpi.tsx";

describe("ui-kpi-blank-tonelabel", () => {
  test("ui-kpi-blank-tonelabel", () => {
    expect(JSON.stringify(Kpi({ label: "Proposals", value: "12", tone: "ok", toneLabel: "   " }))).toContain("Good"); expect(JSON.stringify(Kpi({ label: "Proposals", value: "12", tone: "warn", toneLabel: "" }))).toContain("Warning");
    expect(JSON.stringify(Kpi({ label: "Proposals", value: "12", tone: "ok", toneLabel: "Healthy" }))).toContain("Healthy");
  });
});
