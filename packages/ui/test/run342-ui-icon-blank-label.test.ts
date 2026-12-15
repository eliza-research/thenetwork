import { describe, expect, test } from "vitest";
import { Icon } from "../src/components/Icon.tsx";

describe("ui-icon-blank-label", () => {
  test("ui-icon-blank-label", () => {
    { const out = JSON.stringify(Icon({ name: "close", label: "   " })); expect(out).toContain("\"aria-hidden\":true"); expect(out).not.toContain("\"role\":\"img\""); }
    { expect(JSON.stringify(Icon({ name: "close", label: " Close " }))).toContain("\"aria-label\":\"Close\""); }
  });
});
