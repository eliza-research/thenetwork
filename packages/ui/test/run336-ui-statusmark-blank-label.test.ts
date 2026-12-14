import { describe, expect, test } from "vitest";
import { StatusMark } from "../src/components/console/StatusMark.tsx";

describe("ui-statusmark-blank-label", () => {
  test("ui-statusmark-blank-label", () => {
    expect(JSON.stringify(StatusMark({ tone: "ok", label: "   " }))).toContain("ok"); expect(JSON.stringify(StatusMark({ tone: "warn", label: "", showLabel: true }))).toContain("warn");
    expect(JSON.stringify(StatusMark({ tone: "ok", label: "Good" }))).toContain("Good");
  });
});
