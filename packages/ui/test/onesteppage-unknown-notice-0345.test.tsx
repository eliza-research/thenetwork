import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { OneStepPage } from "../src/components/OneStepPage.tsx";

describe("OneStepPage", () => {
  test("an unknown notice shows no empty warning", () => {
    const html = renderToStaticMarkup(
      <OneStepPage stepKey="phone" notice={"StepBogus" as never}>
        <h1>Your number</h1>
      </OneStepPage>,
    );
    expect(html).not.toContain('role="alert"');
    expect(html).toContain("Your number");
  });

  test("a known notice still shows", () => {
    const html = renderToStaticMarkup(
      <OneStepPage stepKey="phone" notice="StepSignInExpired">
        <h1>Your number</h1>
      </OneStepPage>,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("Your sign-in took too long");
  });
});
