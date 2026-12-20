import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AuthSignupView } from "../src/components/AuthSignupView.tsx";

describe("AuthSignupView", () => {
  test("a site origin ending in slashes still links to the legal pages once", () => {
    const html = renderToStaticMarkup(
      <AuthSignupView
        app="Ntwrk"
        rid="preview"
        consent={{ text: "I agree to receive text messages.", version: "preview" }}
        requiresInvitation={false}
        signupView="preview"
        siteOrigin="https://example.com///"
      />,
    );
    expect(html).toContain('href="https://example.com/terms#sms"');
    expect(html).not.toContain("example.com//terms");
    expect(html).not.toContain("example.com//privacy");
  });
});
