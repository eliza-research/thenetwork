import { describe, expect, test } from "vitest";
import { classifyYesNo } from "@thenetwork/core";
import { consentOf } from "../src/classify.ts";

describe("Spanish paso and no creo in the consent reader", () => {
  test("the pass idiom and a bare no creo refuse in both readers", () => {
    for (const reply of ["paso", "paso esta vez", "yo paso", "gracias, paso", "no creo", "no creo que pueda", "no creo que vaya"]) {
      expect(consentOf(reply).answer, reply).toBe("no");
      expect(classifyYesNo(reply), reply).toBe("no");
    }
  });

  test('"paso por tu casa" stops by instead of refusing, in both readers', () => {
    for (const reply of ["paso por tu casa el jueves", "paso a recogerte el jueves"]) {
      expect(consentOf(reply).answer, reply).toBe("unclear");
      expect(classifyYesNo(reply), reply).toBe("unsure");
    }
    expect(consentOf("si, paso por tu casa el jueves").answer).toBe("yes");
    expect(classifyYesNo("si, paso por tu casa el jueves")).toBe("yes");
  });

  test('"no creo que falte" reassures instead of refusing, in both readers', () => {
    expect(consentOf("no creo que falte").answer).toBe("unclear");
    expect(classifyYesNo("no creo que falte")).toBe("unsure");
    expect(consentOf("si, no creo que falte").answer).toBe("yes");
    expect(classifyYesNo("si, no creo que falte")).toBe("yes");
  });

  test('"i\'ll pass by" stops by instead of refusing, in both readers', () => {
    expect(consentOf("i'll pass by your place thursday").answer).toBe("unclear");
    expect(classifyYesNo("i'll pass by your place thursday")).toBe("unsure");
    expect(consentOf("yes, i'll pass by your place thursday").answer).toBe("yes");
    expect(classifyYesNo("yes, i'll pass by your place thursday")).toBe("yes");
    expect(consentOf("i'll pass").answer).toBe("no");
    expect(classifyYesNo("i'll pass")).toBe("no");
  });

  test('"qué pasó" asks what happened instead of refusing', () => {
    expect(consentOf("¿qué pasó?").answer).toBe("unclear");
    expect(classifyYesNo("¿qué pasó?")).toBe("unsure");
  });
});
