import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

describe("ScopeList", () => {
  test("a repeated scope is described once", () => {
    const html = renderToStaticMarkup(<ScopeList scopes={["apps:read", "apps:read", "membership:read"]} />);
    expect(html.match(/<li/g)).toHaveLength(2);
  });

  test("distinct scopes are all described", () => {
    const html = renderToStaticMarkup(<ScopeList scopes={["apps:read", "membership:read"]} />);
    expect(html.match(/<li/g)).toHaveLength(2);
  });
});
