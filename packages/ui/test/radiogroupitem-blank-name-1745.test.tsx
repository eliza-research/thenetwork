import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { RadioGroup, RadioGroupItem } from "../src/components/RadioGroup.tsx";

it("names the option by its value when the name is only whitespace", () => {
  const html = renderToStaticMarkup(
    <RadioGroup>
      <RadioGroupItem value="weekly">   </RadioGroupItem>
    </RadioGroup>,
  );
  expect(html).toContain(">weekly</label>");
});
it("keeps a real name", () => {
  const html = renderToStaticMarkup(
    <RadioGroup>
      <RadioGroupItem value="weekly">Every week</RadioGroupItem>
    </RadioGroup>,
  );
  expect(html).toContain("Every week");
});
