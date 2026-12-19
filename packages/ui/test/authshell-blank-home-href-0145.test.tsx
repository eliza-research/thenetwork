import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AuthShell } from "../src/components/AuthShell.tsx";

describe("AuthShell", () => {
  test("a blank home href falls back to the site home", () => {
    const html = renderToStaticMarkup(
      <AuthShell app="Love" title="Enter your code" homeHref="  " siteOrigin="https://slop.date">
        <p>Sent to your phone.</p>
      </AuthShell>,
    );
    expect(html).toContain('href="https://slop.date/"');
    expect(html).not.toContain('href="  "');
  });

  test("an explicit home href is kept", () => {
    const html = renderToStaticMarkup(
      <AuthShell app="Love" title="Enter your code" homeHref="/home">
        <p>Sent to your phone.</p>
      </AuthShell>,
    );
    expect(html).toContain('href="/home"');
  });
});
