import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { EmptyState } from "../src/components/EmptyState.tsx";

it("shows no empty line for a whitespace-only title", () => {
  const html = renderToStaticMarkup(<EmptyState title="   "><button>Join</button></EmptyState>);
  expect(html).not.toContain("<p");
  expect(html).toContain("Join");
});
it("still shows a real title", () => {
  const html = renderToStaticMarkup(<EmptyState title="No lanes yet" />);
  expect(html).toContain("No lanes yet");
});
