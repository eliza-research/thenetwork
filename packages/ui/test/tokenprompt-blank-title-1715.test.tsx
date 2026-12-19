import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { TokenPrompt } from "../src/components/console/TokenPrompt.tsx";

const noop = () => {};

it("shows no blank heading and names the form by its field", () => {
  const html = renderToStaticMarkup(
    <TokenPrompt value="" onValueChange={noop} canSubmit={false} onSubmitToken={noop} title="   " />,
  );
  expect(html).not.toContain("<h2");
  expect(html).toContain('aria-label="Observatory token"');
});
it("keeps a real title as the heading", () => {
  const html = renderToStaticMarkup(
    <TokenPrompt value="" onValueChange={noop} canSubmit={false} onSubmitToken={noop} title="Token required" />,
  );
  expect(html).toContain("Token required");
});
