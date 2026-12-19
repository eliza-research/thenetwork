import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ProfileStep } from "../src/components/ProfileStep.tsx";

const base = {
  values: { firstName: "Ana", birthdate: "", consent: false },
  onValuesChange: () => {},
  minJoinAge: 13,
  consentText: "I agree to receive text messages.",
  onSubmitProfile: () => {},
};
const formTag = (html: string) => /<form[^>]*>/.exec(html)?.[0] ?? "";

describe("ProfileStep", () => {
  test("a whitespace-only error leaves the form undescribed", () => {
    const html = renderToStaticMarkup(<ProfileStep {...base} error="   " />);
    expect(formTag(html)).not.toContain("aria-describedby");
  });
  test("a real error still shows and describes the form", () => {
    const html = renderToStaticMarkup(<ProfileStep {...base} error=" That name is taken. " />);
    expect(formTag(html)).toContain("aria-describedby");
    expect(html).toContain("That name is taken.");
  });
});
