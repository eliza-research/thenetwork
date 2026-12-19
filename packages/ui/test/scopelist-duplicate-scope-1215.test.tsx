import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";
import { scopeName, scopes as knownScopes } from "@thenetwork/core/rules/authorizationPages";

describe("ScopeList", () => {
  test("the same scope twice is described once", () => {
    const name = scopeName(knownScopes[0]!);
    const html = renderToStaticMarkup(<ScopeList scopes={[name, name]} />);
    expect(html.match(/<li/g)).toHaveLength(1);
  });

  test("distinct scopes are each described", () => {
    const html = renderToStaticMarkup(
      <ScopeList scopes={[scopeName(knownScopes[0]!), scopeName(knownScopes[1]!)]} />,
    );
    expect(html.match(/<li/g)).toHaveLength(2);
  });
});
