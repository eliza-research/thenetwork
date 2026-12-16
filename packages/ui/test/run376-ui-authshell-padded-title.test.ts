import { describe, expect, test } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthShell, shellTitleOf } from "../src/components/AuthShell.tsx";

describe("ui-authshell-padded-title", () => {
  test("ui-authshell-padded-title", () => {
    expect(shellTitleOf("  Allow this assistant?  ")).toBe("Allow this assistant?"); expect(renderToStaticMarkup(createElement(AuthShell, { app: "Ntwrk", title: "  Allow this assistant?  " }, "Body"))).toContain(">Allow this assistant?</h1>");
    expect(shellTitleOf("Allow this assistant?")).toBe("Allow this assistant?"); expect(renderToStaticMarkup(createElement(AuthShell, { app: "Ntwrk", title: "Allow" }, createElement("span", null, " details ")))).toContain("> details </span>");
  });
});
