import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { ntwrkBrand } from "../../core/src/generated/brandIdentity.ts";
import { UpdateHandoffView } from "../src/components/UpdateHandoffView.tsx";

describe("UpdateHandoffView with two buttons under one label", () => {
  test("both destinations render with no duplicate-key warning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = renderToStaticMarkup(
        <UpdateHandoffView
          brand={ntwrkBrand}
          buttons={[
            { href: "https://example.com/a", label: "Open update" },
            { href: "https://example.com/b", label: "Open update" },
          ]}
        />,
      );
      expect(html).toContain('href="https://example.com/a"');
      expect(html).toContain('href="https://example.com/b"');
      expect(error.mock.calls.flat().join(" ")).not.toContain("same key");
    } finally {
      error.mockRestore();
    }
  });
});
