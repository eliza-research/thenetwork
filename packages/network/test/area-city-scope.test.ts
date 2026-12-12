import { describe, expect, it } from "vitest";
import { areaOf, extractProfile } from "../src/classify.ts";

describe("areaOf city scoping", () => {
  it("does not learn another city's neighborhood as home", () => {
    expect(areaOf("I live in Williamsburg", "sf").area).toBeUndefined();
    expect(areaOf("I live in Williamsburg", "sf").unknown).toBe(true);
    expect(extractProfile("I live in Williamsburg", "sf").area).toBeUndefined();
  });
  it("does not learn a third person's neighborhood as the member's home", () => {
    expect(areaOf("My sister lives in Williamsburg", "nyc").area).toBeUndefined();
    expect(extractProfile("My sister lives in Williamsburg", "nyc").area).toBeUndefined();
    expect(areaOf("He is based in Greenpoint", "nyc").area).toBeUndefined();
    expect(areaOf("I told my sister who lives in Williamsburg", "nyc").area).toBeUndefined();
    expect(extractProfile("I told my sister who lives in Williamsburg", "nyc").area).toBeUndefined();
    expect(areaOf("My sister and I live in Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("meet in Greenpoint", "nyc").area).toBe("Greenpoint");
  });
  it("resolves colliding names in the member's city", () => {
    expect(areaOf("I live in Midtown", "miami").area).toBe("Design District / Midtown");
    expect(areaOf("I live in Chinatown", "la").area).toBe("Arts District / DTLA");
    expect(areaOf("I live in Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("I live in the Mission", "sf").area).toBe("Mission District");
  });
  it("does not record a neighborhood the member rejects as their area", () => {
    expect(areaOf("don't meet in Williamsburg anymore, Greenpoint is better", "nyc").area).toBe("Greenpoint");
    expect(areaOf("no more Williamsburg, Greenpoint from now on", "nyc").area).toBe("Greenpoint");
    expect(areaOf("not Williamsburg anymore", "nyc").area).toBeUndefined();
    expect(areaOf("I don't want to meet in Williamsburg anymore", "nyc").area).toBeUndefined();
    expect(areaOf("I don't live in Williamsburg", "nyc").area).toBeUndefined();
    expect(extractProfile("don't meet in Williamsburg anymore, Greenpoint is better", "nyc").area).toBe("Greenpoint");
    expect(extractProfile("not Williamsburg anymore", "nyc").area).toBeUndefined();
  });
  it("keeps direct area statements after the rejection guard", () => {
    expect(areaOf("I live in Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("used to live in Williamsburg, now I'm in Greenpoint", "nyc").area).toBe("Greenpoint");
    expect(areaOf("meet in Greenpoint or Williamsburg", "nyc").area).toBe("Greenpoint");
    expect(areaOf("no doubt I'm in Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("no worries I'm in Williamsburg", "nyc").area).toBe("Williamsburg");
    expect(areaOf("no problem I'm in Williamsburg", "nyc").area).toBe("Williamsburg");
  });
});
