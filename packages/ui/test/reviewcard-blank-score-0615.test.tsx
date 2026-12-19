import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vitest";
import { ReviewCard } from "../src/components/console/ReviewCard.tsx";

const ctl = { cardKey: "opp-1", revision: 1, mode: "IdleReview" as const, noteNeeded: false };
const view = (score?: string) => (
  <ReviewCard ctl={ctl} selected={false} title="Maya + Jon" score={score} onSelect={() => undefined} />
);

describe("ReviewCard", () => {
  test("a blank score shows no empty score slot", () => {
    for (const score of ["", "   "]) {
      expect(renderToStaticMarkup(view(score))).not.toContain("ml-auto");
    }
  });
  test("a real score still shows, trimmed", () => {
    expect(renderToStaticMarkup(view("  0.82  "))).toContain(">0.82<");
  });
});
