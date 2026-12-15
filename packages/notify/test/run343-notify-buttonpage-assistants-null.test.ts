import { describe, expect, test } from "vitest";
import { buttonPageButtons } from "../src/links.ts";

describe("notify-buttonpage-assistants-null", () => {
  test("notify-buttonpage-assistants-null", () => {
    { expect(buttonPageButtons("T-7F3K9Q", null as never, "+15555550100")).toEqual([{ label: "Reply by text", href: "sms:+15555550100" }]); }
    { expect(buttonPageButtons("T-7F3K9Q", ["claude"]).map(b => b.label)).toEqual(["Open in Claude"]); }
    { expect(buttonPageButtons("T-7F3K9Q", ["bogus"] as never, "+15555550100")).toEqual([{ label: "Reply by text", href: "sms:+15555550100" }]); }
  });
});
