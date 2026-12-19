import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { AgentLogo } from "../src/components/AgentLogo.tsx";
import type { AgentId } from "@thenetwork/core/rules/landingEntry";

describe("AgentLogo", () => {
  test("an agent naming no known agent shows nothing", () => {
    for (const agent of ["constructor", "toString", "SomethingElse"]) {
      expect(renderToStaticMarkup(<AgentLogo agent={agent as AgentId} />)).toBe("");
    }
  });

  test("a known agent still draws its logo", () => {
    const html = renderToStaticMarkup(<AgentLogo agent="Claude" />);
    expect(html).toContain('role="img"');
    expect(html).toContain("<path");
  });
});
