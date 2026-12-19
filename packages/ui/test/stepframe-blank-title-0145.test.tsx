import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { StepFrame } from "../src/components/StepFrame.tsx";

describe("StepFrame", () => {
  test("a blank title shows no empty heading", () => {
    const html = renderToStaticMarkup(
      <StepFrame title="   ">
        <p>Sent to your phone.</p>
      </StepFrame>,
    );
    expect(html).not.toContain("<h1");
    expect(html).toContain("Sent to your phone.");
  });

  test("a real title still heads the step", () => {
    const html = renderToStaticMarkup(
      <StepFrame title="Enter the code">
        <p>Sent to your phone.</p>
      </StepFrame>,
    );
    expect(html).toContain("<h1");
    expect(html).toContain("Enter the code");
  });
});
