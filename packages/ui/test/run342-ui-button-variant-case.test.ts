import { describe, expect, test } from "vitest";
import { Button } from "../src/components/Button.tsx";

describe("ui-button-variant-case", () => {
  test("ui-button-variant-case", () => {
    { const out = JSON.stringify(Button({ variant: " Primary " as never, size: " LG " as never, children: "Go" })); expect(out).toContain("bg-primary"); expect(out).toContain("h-10"); }
    { expect(JSON.stringify(Button({ variant: "primary", size: "md", children: "Go" }))).toContain("bg-primary"); }
  });
});
