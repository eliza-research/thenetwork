import { describe, expect, test } from "vitest";
import { classifyYesNo } from "@thenetwork/core";
import { consentOf, parseProbeReply } from "../src/classify.ts";

describe("keen as a yes", () => {
  test("i'm keen reads as yes in both consent readers, like i'm down", () => {
    expect(consentOf("i'm down").answer).toBe("yes");
    expect(consentOf("i'm keen").answer).toBe("yes");
    expect(consentOf("i am keen").answer).toBe("yes");
    expect(consentOf("i'm so keen").answer).toBe("yes");
    expect(classifyYesNo("i'm keen")).toBe("yes");
    expect(classifyYesNo("i'm so keen")).toBe("yes");
  });

  test("not keen is not a yes, and a keen eye is not an answer", () => {
    expect(consentOf("i'm not keen").answer).toBe("no");
    expect(classifyYesNo("i'm not keen")).not.toBe("yes");
    expect(classifyYesNo("she has a keen eye")).not.toBe("yes");
  });
});

test.each(["I’m keen!", "I'm really keen, thanks", "I am very keen"])("a complete answer accepts a probe: %s", text => {
  expect(parseProbeReply(text).answer).toBe("yes");
  expect(consentOf(text).answer).toBe("yes");
  expect(classifyYesNo(text)).toBe("yes");
});

test.each([
  "I'm keen to learn more", "I am keen on cooking", "I'm keen to discuss other options",
  "I'm keen if Sam comes", "I'm keen?", "She said I'm keen", "I'm keen but I can't make it",
])("interest alone does not accept a probe: %s", text => {
  expect(parseProbeReply(text).answer).not.toBe("yes");
  expect(consentOf(text).answer).not.toBe("yes");
  expect(classifyYesNo(text)).not.toBe("yes");
});
