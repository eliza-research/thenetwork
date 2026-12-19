import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { Prose } from "../src/components/Prose.tsx";

describe("Prose", () => {
  test("no words shows no empty text block", () => {
    expect(renderToStaticMarkup(<Prose>   </Prose>)).toBe("");
  });

  test("real long text still shows", () => {
    const html = renderToStaticMarkup(
      <Prose>
        <p>Terms</p>
      </Prose>,
    );
    expect(html).toContain("Terms");
  });
});
