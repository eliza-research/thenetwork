import { Window } from "happy-dom";
import { afterAll, describe, expect, test } from "vitest";
import { installDom } from "./dom.ts";

const window = new Window({ url: "http://127.0.0.1/" });
const restore = installDom(window, { window, document: window.document });
afterAll(() => restore());

const { num, pct } = await import("../web/ui.tsx");

describe("console number formatting", () => {
  test("finite values format as before", () => {
    expect(pct(0.5)).toBe("50%");
    expect(pct(0.1234, 1)).toBe("12.3%");
    expect(num(1234567)).toBe("1,234,567");
  });

  test("a non-finite share or count reads as missing", () => {
    expect(pct(Number.NaN)).toBe("—");
    expect(pct(Number.POSITIVE_INFINITY)).toBe("—");
    expect(num(Number.NaN)).toBe("—");
    expect(num(Number.NEGATIVE_INFINITY)).toBe("—");
  });

  test("an out-of-range decimal count does not throw", () => {
    expect(pct(0.5, 101)).toBe("50.0000000000%");
    expect(pct(0.5, Number.NaN)).toBe("50%");
  });
});
