import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vitest";
import { LegalDocument } from "../src/components/LegalDocument.tsx";
import type { AppKey } from "@thenetwork/core/rules/brandIdentity";

describe("LegalDocument", () => {
  test("sections that share a heading render without a duplicate-key warning", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const html = renderToStaticMarkup(
        <LegalDocument
          app={"ntwrk" as AppKey}
          text={{
            title: "Terms",
            effective: "Effective today",
            intro: "Intro",
            sections: [
              { heading: "Contact", body: <p>First</p> },
              { heading: "Contact", body: <p>Second</p> },
            ],
          }}
        />,
      );
      expect(html).toContain("First");
      expect(html).toContain("Second");
      const warnings = error.mock.calls.flat().join(" ");
      expect(warnings).not.toContain("same key");
    } finally {
      error.mockRestore();
    }
  });
});
