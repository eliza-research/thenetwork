import { describe, expect, test } from "vitest";
import { assetRoutes } from "../src/web-assets.ts";

const file = (path: string, text: string) => ({
  path,
  contents: new TextEncoder().encode(text),
});

describe("observatory web asset routes", () => {
  test("two outputs with one basename do not silently overwrite each other", () => {
    expect(() =>
      assetRoutes([file("dist/main.js", "a"), file("dist/chunks/main.js", "b")]),
    ).toThrow(/duplicate web asset route \/assets\/main\.js/);
  });

  test("distinct outputs keep their routes and content types", async () => {
    const routes = assetRoutes([file("dist/main.js", "js"), file("dist/main.css", "css")]);
    expect(Object.keys(routes).sort()).toEqual(["/assets/main.css", "/assets/main.js"]);
    expect(routes["/assets/main.js"]!().headers.get("content-type")).toContain("text/javascript");
    expect(routes["/assets/main.css"]!().headers.get("content-type")).toContain("text/css");
    expect(await routes["/assets/main.js"]!().text()).toBe("js");
  });
});
