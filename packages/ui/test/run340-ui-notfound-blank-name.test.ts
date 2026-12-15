import { describe, expect, test } from "vitest";
import { NotFoundView } from "../src/components/NotFoundView.tsx";

describe("ui-notfound-blank-name", () => {
  test("ui-notfound-blank-name", () => {
    const out = JSON.stringify(NotFoundView({ name: "  ", href: " " })); expect(out).toContain("Back to the landing page"); expect(out).toContain("\"/\"");
    expect(JSON.stringify(NotFoundView({ name: "slop.date" }))).toContain("Back to slop.date");
  });
});
