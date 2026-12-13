import { describe, expect, test } from "vitest";
import { classifyYesNo } from "@thenetwork/core";
import { consentOf } from "../src/classify.ts";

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
