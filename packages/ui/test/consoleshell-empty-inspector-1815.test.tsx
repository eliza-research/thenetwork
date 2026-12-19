import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConsoleShell } from "../src/components/console/ConsoleShell.tsx";

it("shows no inspector column when the workspace has no inspector", () => {
  const html = renderToStaticMarkup(<ConsoleShell view="WorkspaceView" topBar={<span>Top</span>} stage={<span>Stage</span>} />);
  expect(html).not.toContain("<aside");
  expect(html).toContain("Stage");
});
it("still shows the inspector column when an inspector is given", () => {
  const html = renderToStaticMarkup(
    <ConsoleShell view="WorkspaceView" topBar={<span>Top</span>} stage={<span>Stage</span>} inspector={<p>Inspector body</p>} />,
  );
  expect(html).toContain("<aside");
  expect(html).toContain("Inspector body");
});
