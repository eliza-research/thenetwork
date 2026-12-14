import { describe, expect, test } from "vitest";
import { renderMarketingTemplate } from "../src/marketingTemplates.ts";

describe("sim-marketing-city-prototype", () => {
  test("sim-marketing-city-prototype", () => {
    expect(renderMarketingTemplate({ platform: "x", role: "prospect", sentiment: "warm", city: "constructor", seedKey: "s" } as never).metadata.city).toBe("constructor");
  });
});
