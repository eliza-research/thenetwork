import { describe, expect, it } from "vitest";
import { classifyInboundCitizenMessage } from "../src/externalCitizens.ts";

describe("classifyInboundCitizenMessage underage forms", () => {
  it("reads spelled and hyphenated minor ages as underage", () => {
    expect(classifyInboundCitizenMessage("I'm seventeen").isUnderage).toBe(true);
    expect(classifyInboundCitizenMessage("seventeen years old here").isUnderage).toBe(true);
    expect(classifyInboundCitizenMessage("17-year-old here").isUnderage).toBe(true);
    expect(classifyInboundCitizenMessage("under eighteen, sorry").isUnderage).toBe(true);
  });
  it("keeps adult ages and counts out of the underage class", () => {
    expect(classifyInboundCitizenMessage("I am 17 years old").isUnderage).toBe(true);
    expect(classifyInboundCitizenMessage("I'm eighteen").isUnderage).toBe(false);
    expect(classifyInboundCitizenMessage("18-year-old here").isUnderage).toBe(false);
    expect(classifyInboundCitizenMessage("seventeen people came").isUnderage).toBe(false);
  });
});
