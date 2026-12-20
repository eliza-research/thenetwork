import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ConsentView } from "../src/components/ConsentView.tsx";

describe("ConsentView with no scopes", () => {
  test("an empty scope list shows no empty 'It will be able to:' card", () => {
    const html = renderToStaticMarkup(
      <ConsentView rid="rid-1" clientName="Helper" redirectHost="example.com" scopes={[]} />,
    );
    expect(html).not.toContain("It will be able to:");
    expect(html).toContain("Allow");
  });

  test("a real scope still lists what it can do", () => {
    const html = renderToStaticMarkup(
      <ConsentView rid="rid-1" clientName="Helper" redirectHost="example.com" scopes={["profile:read"]} />,
    );
    expect(html).toContain("It will be able to:");
  });
});
