import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

describe("ScopeList with no scopes", () => {
  test("shows no empty list", () => {
    expect(renderToStaticMarkup(<ScopeList scopes={[]} />)).toBe("");
  });

  test("a real scope is still described", () => {
    const html = renderToStaticMarkup(<ScopeList scopes={["apps:read"]} />);
    expect(html).toContain("<ul");
    expect(html).toContain("<li>");
  });
});
