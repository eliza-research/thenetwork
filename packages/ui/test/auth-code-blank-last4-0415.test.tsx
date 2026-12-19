import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AuthCodeView } from "../src/components/AuthCodeView.tsx";

describe("AuthCodeView", () => {
  test("a blank last-four still says where the code went", () => {
    const html = renderToStaticMarkup(<AuthCodeView app="Friendship" rid="r_0123456789abcdefghijk" last4="   " />);
    expect(html).toContain("Sent to your phone.");
    expect(html).not.toContain("•••");
  });
  test("a real last-four still shows, trimmed", () => {
    expect(renderToStaticMarkup(<AuthCodeView app="Friendship" rid="r_0123456789abcdefghijk" last4=" 0100 " />)).toContain("Sent to ••• 0100.");
  });
});
