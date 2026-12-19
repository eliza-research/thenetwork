import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { TopBar } from "../src/components/console/TopBar.tsx";

describe("TopBar", () => {
  test("a blank end holds no empty end controls", () => {
    const html = renderToStaticMarkup(<TopBar brand="Console" end="   " />);
    expect(html).not.toContain("ml-auto");
  });

  test("real end controls still sit at the end", () => {
    const html = renderToStaticMarkup(<TopBar brand="Console" end={<button type="button">Help</button>} />);
    expect(html).toContain("ml-auto");
    expect(html).toContain("Help");
  });
});
