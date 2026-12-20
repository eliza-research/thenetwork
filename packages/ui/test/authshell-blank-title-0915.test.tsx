import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AuthShell } from "../src/components/AuthShell.tsx";

describe("AuthShell blank title", () => {
  test("a blank title shows no empty heading", () => {
    const html = renderToStaticMarkup(
      <AuthShell app="Love" title="   ">
        <p>Sent to your phone.</p>
      </AuthShell>,
    );
    expect(html).not.toContain("<h1");
    expect(html).toContain("Sent to your phone.");
  });
  test("a real title is still the heading", () => {
    const html = renderToStaticMarkup(
      <AuthShell app="Love" title="Enter your code">
        <p>Sent to your phone.</p>
      </AuthShell>,
    );
    expect(html).toContain(">Enter your code</h1>");
  });
});
