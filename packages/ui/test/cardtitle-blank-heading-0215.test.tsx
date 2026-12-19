import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { CardTitle } from "../src/components/Card.tsx";

describe("CardTitle", () => {
  test("a blank title shows no empty heading", () => {
    expect(renderToStaticMarkup(<CardTitle>   </CardTitle>)).toBe("");
  });

  test("a real title still heads the card", () => {
    const html = renderToStaticMarkup(<CardTitle>Members</CardTitle>);
    expect(html).toContain("<h3");
    expect(html).toContain("Members");
  });
});
