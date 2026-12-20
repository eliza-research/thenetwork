import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AgentLogo } from "../src/components/AgentLogo.tsx";

describe("AgentLogo accessible name", () => {
  test("aria-labelledby names the logo without a competing aria-label", () => {
    const html = renderToStaticMarkup(<AgentLogo agent="ChatGpt" aria-labelledby="agent-name" />);
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-labelledby="agent-name"');
    expect(html).not.toContain("aria-label");
  });

  test("a blank aria-label falls back to the agent's name", () => {
    const html = renderToStaticMarkup(<AgentLogo agent="ChatGpt" aria-label="  " />);
    expect(html).toContain('role="img"');
    expect(html).not.toContain('aria-label="  "');
    expect(html).toMatch(/aria-label="[^"]+"/);
  });

  test("aria-hidden still silences the logo", () => {
    const html = renderToStaticMarkup(<AgentLogo agent="ChatGpt" aria-hidden />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('role="img"');
    expect(html).not.toContain("aria-label");
  });
});
