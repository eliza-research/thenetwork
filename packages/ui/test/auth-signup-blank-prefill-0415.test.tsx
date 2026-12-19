import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AuthSignupView } from "../src/components/AuthSignupView.tsx";

const base = {
  app: "Friendship" as const,
  rid: "r_0123456789abcdefghijk",
  consent: { text: "I agree to receive recurring text messages.", version: "example" },
  requiresInvitation: false,
  signupView: "example-signup-view",
};

describe("AuthSignupView", () => {
  test("a whitespace-only prefill shows no draft note and no blank name value", () => {
    const html = renderToStaticMarkup(<AuthSignupView {...base} prefill={{ firstName: "   " }} />);
    expect(html).not.toContain("Check the details from your agent");
    expect(html).not.toContain('value="   "');
  });
  test("a real prefill still shows the draft note and the name", () => {
    const html = renderToStaticMarkup(<AuthSignupView {...base} prefill={{ firstName: "Ari" }} />);
    expect(html).toContain("Check the details from your agent");
    expect(html).toContain('value="Ari"');
  });
});
