import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RequestRow } from "../src/components/console/RequestRow.tsx";

const row = (tries: number) =>
  renderToStaticMarkup(
    <table>
      <tbody>
        <RequestRow opened="Mon" member="Maya" label="coffee" outcome="OpenOutcome" outcomeLabel="open" tries={tries} age="2h" />
      </tbody>
    </table>,
  );
it("shows 0 tries when the try count is not a usable number", () => {
  expect(row(Number.NaN)).not.toContain("NaN");
  expect(row(Number.NaN)).toContain(">0<");
  expect(row(-1)).toContain(">0<");
});
it("still shows a real try count", () => {
  expect(row(3)).toContain(">3<");
});
