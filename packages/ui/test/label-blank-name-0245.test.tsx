import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Label } from "../src/components/Label.tsx";

describe("Label", () => {
  test("a blank name shows nothing", () => {
    expect(renderToStaticMarkup(<Label htmlFor="phone">   </Label>)).toBe("");
  });

  test("a real name still labels the control", () => {
    const html = renderToStaticMarkup(<Label htmlFor="phone">Phone</Label>);
    expect(html).toContain("<label");
    expect(html).toContain("Phone");
  });
});
