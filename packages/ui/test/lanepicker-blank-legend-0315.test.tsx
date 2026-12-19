import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { LanePicker } from "../src/components/LanePicker.tsx";

describe("LanePicker", () => {
  test("a blank legend still names the lane group", () => {
    const html = renderToStaticMarkup(<LanePicker legend="   " />);
    expect(html).toContain("What you're open to");
  });

  test("a real legend is unchanged", () => {
    const html = renderToStaticMarkup(<LanePicker legend="Pick lanes" />);
    expect(html).toContain("Pick lanes");
  });
});
