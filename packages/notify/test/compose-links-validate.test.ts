import { describe, expect, test } from "vitest";
import { composeThreadText, headline } from "../src/compose.ts";
import { buttonPageButtons, buttonPageLink } from "../src/links.ts";
const item = (summary: string) => ({
  id: "inb_1", personId: "per_1", app: "friends", eventType: "plan", subjectId: "sub_1",
  dedupeKey: "k1", urgency: "requested" as const, summary, createdAt: 1_760_000_000_000,
});
describe("notify compose and links validation", () => {
  test("headline count, blank lines, base url and sms reply", () => {
    expect(() => headline(Number.NaN)).toThrow(/headline/);
    expect(() => headline(0)).toThrow(/headline/);
    expect(composeThreadText([item("  "), item("Dinner at 7")])).toBe("Dinner at 7");
    expect(buttonPageLink("T-234567", "https://ntwrk.party//?x=1")).toBe("https://ntwrk.party/t/T-234567");
    const buttons = buttonPageButtons("T-234567", ["claude"], "+12125550199?body=hi");
    expect(buttons.at(-1)?.href).toBe("sms:+12125550199");
  });
});
