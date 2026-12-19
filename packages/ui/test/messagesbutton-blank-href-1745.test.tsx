import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MessagesButton } from "../src/components/MessagesButton.tsx";

it("does not link back to the same page when the href is only whitespace", () => {
  const html = renderToStaticMarkup(<MessagesButton href="   " />);
  expect(html).not.toContain("href=");
  expect(html).toContain('aria-disabled="true"');
});
it("keeps a real sms href", () => {
  const html = renderToStaticMarkup(<MessagesButton href="sms:+15555550100?body=join" />);
  expect(html).toContain('href="sms:+15555550100?body=join"');
});
