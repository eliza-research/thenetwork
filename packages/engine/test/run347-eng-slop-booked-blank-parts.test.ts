import { describe, expect, test } from "vitest";
import { slopBookedText, slopCheckInText } from "../src/packs/dating/copy.ts";

describe("eng-slop-booked-blank-parts", () => {
  test("eng-slop-booked-blank-parts", () => {
    expect(slopBookedText(" ", " ", " ")).toContain("a first date with your match, soon");
    expect(slopBookedText("Ana", "Saturday 7pm", "the cafe")).toContain("a first date with Ana, Saturday 7pm");
    expect(slopCheckInText("  ")).toContain("How did your date with your match go?");
    expect(slopCheckInText("Ana")).toContain("How did your date with Ana go?");
    expect(slopCheckInText("\u200b")).toContain("How did your date with your match go?");
    expect(slopBookedText("\u2060", "Saturday 7pm", "\u200b")).toContain("a first date with your match, Saturday 7pm. Meet at the place you agreed");
  });
});
