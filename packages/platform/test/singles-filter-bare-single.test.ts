import { describe, expect, test } from "vitest";
import { isSinglesEventCandidate } from "../src/external-recs/events.ts";

describe("strict singles filter: bare single is not a singles event", () => {
  test("generic events mentioning single outside a singles phrase are refused", () => {
    expect(
      isSinglesEventCandidate({
        title: "Single-Origin Coffee Tasting",
        summary: "Taste single origin beans",
        tags: [],
      }),
    ).toBe(false);
    expect(
      isSinglesEventCandidate({
        title: "Single Malt Whisky Night",
        summary: "A guided tasting",
        tags: [],
      }),
    ).toBe(false);
    expect(
      isSinglesEventCandidate({
        title: "Gallery Late Opening",
        summary: "Single ticket entry, couples welcome",
        tags: [],
      }),
    ).toBe(false);
  });

  test("real singles phrasing still passes", () => {
    expect(
      isSinglesEventCandidate({
        title: "Williamsburg Singles Mixer",
        summary: "Meet singles in SoHo",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Speed Dating Night",
        summary: "Eight minute rounds",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single Professionals Social",
        summary: "After work drinks",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single & Mingle Night",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single and Mingle Social",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single Ladies Night",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single Men Social",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single Women Mixer",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({ title: "Single Night", summary: "", tags: [] }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single-Night Social",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "Single's Night Out",
        summary: "",
        tags: [],
      }),
    ).toBe(true);
    expect(
      isSinglesEventCandidate({
        title: "NYC React Builders Meetup",
        summary: "Lightning talks",
        tags: ["tech"],
      }),
    ).toBe(false);
  });
});
