import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { LegalDocument } from "../src/components/LegalDocument.tsx";

describe("LegalDocument", () => {
  test("blank title, date, intro and heading show no empty lines", () => {
    const html = renderToStaticMarkup(
      <LegalDocument
        app="Love"
        text={{
          title: "   ",
          effective: " ",
          intro: "  ",
          sections: [
            { heading: " ", body: <p>Body</p> },
            { heading: "Rules", body: <p>More</p> },
          ],
        }}
      />,
    );
    expect(html).not.toContain("<h1");
    expect(html).not.toContain("<h2> </h2>");
    expect(html).toContain("Body");
    expect(html).toContain("<h2>Rules</h2>");
  });

  test("real legal text still shows", () => {
    const html = renderToStaticMarkup(
      <LegalDocument app="Love" text={{ title: "Terms", effective: "Effective today", intro: "Welcome", sections: [] }} />,
    );
    expect(html).toContain("<h1>Terms</h1>");
    expect(html).toContain("Effective today");
    expect(html).toContain("Welcome");
  });
});
