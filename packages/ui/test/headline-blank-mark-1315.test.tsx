import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Headline } from "../src/components/Headline.tsx";

describe("Headline", () => {
  test("a blank mark renders no empty highlighted pill", () => {
    const html = renderToStaticMarkup(<Headline lead="Join " mark="  " tail="today" />);
    expect(html).not.toContain("<mark");
    expect(html).toContain("Join today");
  });

  test("a real mark is still highlighted", () => {
    const html = renderToStaticMarkup(<Headline lead="Join " mark="ntwrk" tail=" today" />);
    expect(html).toContain("<mark");
    expect(html).toContain("ntwrk");
  });
});
