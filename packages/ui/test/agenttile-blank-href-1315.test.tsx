import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AgentTile } from "../src/components/AgentTile.tsx";

describe("AgentTile", () => {
  test("a blank href renders a button, not a link to the same page", () => {
    const html = renderToStaticMarkup(<AgentTile agent="ChatGpt" href="  " />);
    expect(html).toContain("<button");
    expect(html).not.toContain("<a ");
  });

  test("a real href still renders the link", () => {
    const html = renderToStaticMarkup(<AgentTile agent="ChatGpt" href="https://chatgpt.com/" />);
    expect(html).toContain('href="https://chatgpt.com/"');
  });
});
