import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { FlowNotice } from "../src/components/FlowNotice.tsx";
import type { FlowNotice as FlowNoticeState } from "@thenetwork/core/rules/browserJoin";

describe("FlowNotice", () => {
  test("a notice naming no known notice shows nothing", () => {
    for (const notice of ["constructor", "toString", "SomethingElse"]) {
      expect(renderToStaticMarkup(<FlowNotice notice={notice as FlowNoticeState} />)).toBe("");
    }
    expect(renderToStaticMarkup(<FlowNotice notice="NoNotice" />)).toBe("");
  });

  test("a known notice still shows its message", () => {
    const html = renderToStaticMarkup(<FlowNotice notice="SessionEnded" />);
    expect(html).toContain('role="alert"');
    expect(html.length).toBeGreaterThan(50);
  });
});
