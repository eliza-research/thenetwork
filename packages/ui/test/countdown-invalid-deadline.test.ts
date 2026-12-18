import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Countdown } from "../src/components/console/Countdown.tsx";

describe("Countdown with an invalid deadline", () => {
  it("renders instead of throwing on toISOString", () => {
    const html = renderToString(createElement(Countdown, { deadline: Number.NaN, now: 0 }));
    expect(html).toContain("<time");
    expect(html).not.toContain("datetime=");
  });

  it("keeps the dateTime of a real deadline", () => {
    const deadline = Date.UTC(2026, 11, 19, 12);
    const html = renderToString(createElement(Countdown, { deadline, now: deadline - 60_000 }));
    expect(html).toContain(`datetime="${new Date(deadline).toISOString()}"`);
  });
});
