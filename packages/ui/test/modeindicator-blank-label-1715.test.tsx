import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ModeIndicator } from "../src/components/console/ModeIndicator.tsx";

it("names the simulated world when its label is only whitespace", () => {
  const html = renderToStaticMarkup(<ModeIndicator mode="SimulatedMode" label="LOVE - SIM" simulatedLabel="   " />);
  expect(html).toContain('aria-label="Simulated world"');
});
it("names real data when its label is only whitespace", () => {
  const html = renderToStaticMarkup(<ModeIndicator mode="RealMode" label="LOVE - PROD" realLabel=" " />);
  expect(html).toContain('aria-label="Real data"');
});
it("keeps a real shape label", () => {
  const html = renderToStaticMarkup(<ModeIndicator mode="SimulatedMode" label="LOVE - SIM" simulatedLabel="Practice world" />);
  expect(html).toContain('aria-label="Practice world"');
});
