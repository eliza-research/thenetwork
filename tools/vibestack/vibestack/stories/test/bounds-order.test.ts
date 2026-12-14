import { expect, it } from "vitest";
import type { Found } from "../analyze.ts";
import { plan } from "../variants.ts";

const meter = (bounds: unknown): Found => ({
  name: "Meter",
  file: "Meter.tsx",
  line: 1,
  description: "",
  package: "kit",
  props: [{ name: "value", kind: "number", required: true }],
  meta: {
    file: "Meter.meta.ts",
    args: {},
    examples: {},
    states: {},
    bounds: { value: bounds },
    open: false,
    decorator: false,
    play: [],
    extra: [],
  },
  design: [],
  inherited: [],
});

it("a bound written greatest-first or with a non-finite end is reported, not planned as min and max stories", () => {
  for (const bounds of [[10, 0], [Number.NaN, 10], [0, Number.POSITIVE_INFINITY]]) {
    const planned = plan(meter(bounds), 10);
    expect(planned.diagnostics).toEqual([
      'Meter: `bounds` of "value" must be written out as two numbers, `[least, greatest]`, in Meter.meta.ts',
    ]);
    expect(planned.stories.map((story) => story.export)).toEqual(["Default"]);
    expect(planned.catalog).toEqual([
      { id: "kit-meter--default", name: "Default", kind: "default", args: { value: 0 } },
    ]);
  }
});

it("a bound in order still plans its min and max stories", () => {
  const planned = plan(meter([0, 10]), 10);
  expect(planned.diagnostics).toEqual([]);
  expect(planned.stories.map((story) => story.export)).toEqual(["Default", "ValueMin", "ValueMax"]);
  expect(planned.catalog.map((story) => story.args)).toEqual([{ value: 0 }, { value: 0 }, { value: 10 }]);
});
