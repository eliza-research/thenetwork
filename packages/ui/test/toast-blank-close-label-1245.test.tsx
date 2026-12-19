import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Toast } from "../src/components/Toast.tsx";

describe("Toast", () => {
  test("a blank close label falls back to Close", () => {
    const html = renderToStaticMarkup(<Toast onDismiss={() => {}} closeLabel="  ">Saved</Toast>);
    expect(html).toContain('aria-label="Close"');
  });

  test("a real close label is kept", () => {
    const html = renderToStaticMarkup(<Toast onDismiss={() => {}} closeLabel="Dismiss">Saved</Toast>);
    expect(html).toContain('aria-label="Dismiss"');
  });
});
