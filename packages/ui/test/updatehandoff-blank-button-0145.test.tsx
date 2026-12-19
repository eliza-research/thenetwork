import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ntwrkBrand } from "../../core/src/generated/brandIdentity.ts";
import { UpdateHandoffView } from "../src/components/UpdateHandoffView.tsx";

describe("UpdateHandoffView", () => {
  test("buttons with a blank href or label are not offered", () => {
    const html = renderToStaticMarkup(
      <UpdateHandoffView
        brand={ntwrkBrand}
        buttons={[
          { href: "", label: "Open in app" },
          { href: "https://example.com/update", label: "  " },
          { href: "https://example.com/open", label: "Open update" },
        ]}
      />,
    );
    expect(html).not.toContain("Open in app");
    expect(html).not.toContain("https://example.com/update");
    expect(html).toContain('href="https://example.com/open"');
    expect(html).toContain("Open update");
  });
});
