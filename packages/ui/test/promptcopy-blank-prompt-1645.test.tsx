import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { PromptCopy } from "../src/components/PromptCopy.tsx";

it("shows no empty prompt box or Copy button for a whitespace-only prompt", () => {
  const html = renderToStaticMarkup(<PromptCopy prompt="   " copy={"CopyIdle" as never} canCopy />);
  expect(html).toBe("");
});
it("still shows a real prompt", () => {
  const html = renderToStaticMarkup(<PromptCopy prompt="join love" copy={"CopyIdle" as never} />);
  expect(html).toContain("join love");
});
