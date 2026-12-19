import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { SmsTerms } from "../src/components/SmsTerms.tsx";

const items = {
  SmsProgram: "Program",
  SmsFrequency: "Frequency",
  SmsStopEverything: "Stop",
  SmsLeaveOne: "Leave",
  SmsStartAgain: "Start",
  SmsHelp: "Help",
  SmsCosts: "Costs",
  SmsNoMarketingShare: "No sharing",
};

describe("SmsTerms", () => {
  test("a blank lead and note show no empty paragraph or item", () => {
    const html = renderToStaticMarkup(
      <SmsTerms
        app="Ntwrk"
        text={{ heading: "Text messaging", lead: "   ", items, optIn: { label: "Opt in", ways: {}, close: "   " }, optInNote: "   " }}
      />,
    );
    expect(html).not.toContain("<p>");
    expect(html.match(/<li>/g)).toHaveLength(9);
  });

  test("a real lead and note still show", () => {
    const html = renderToStaticMarkup(
      <SmsTerms
        app="Ntwrk"
        text={{ heading: "Text messaging", lead: "About texts", items, optIn: { label: "Opt in", ways: {} }, optInNote: "One more thing" }}
      />,
    );
    expect(html).toContain("About texts");
    expect(html).toContain("One more thing");
    expect(html.match(/<li>/g)).toHaveLength(10);
  });
});
