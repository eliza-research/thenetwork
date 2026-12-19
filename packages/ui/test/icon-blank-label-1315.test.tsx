import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Icon } from "../src/components/Icon.tsx";

describe("Icon", () => {
  test("a blank label leaves the icon decorative", () => {
    const html = renderToStaticMarkup(<Icon name="close" label="  " />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="img"');
  });

  test("a real label still names the icon", () => {
    const html = renderToStaticMarkup(<Icon name="close" label="Close" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="Close"');
  });
});
