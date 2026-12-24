import { describe, expect, it } from "vitest";
import { areaOf, extractProfile, extractTargetCity } from "../src/classify.ts";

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
  it("does not record a neighborhood refused as not working or to avoid", () => {
    expect(areaOf("Williamsburg doesn't work for me, Greenpoint please", "nyc").area).toBe("Greenpoint");
    expect(areaOf("Williamsburg does not work for me, Greenpoint please", "nyc").area).toBe("Greenpoint");
    expect(areaOf("Williamsburg won't work, Greenpoint please", "nyc").area).toBe("Greenpoint");
    expect(areaOf("avoid Williamsburg, Greenpoint please", "nyc").area).toBe("Greenpoint");
    expect(areaOf("skip Williamsburg, Greenpoint please", "nyc").area).toBe("Greenpoint");
    expect(areaOf("Williamsburg works for me", "nyc").area).toBe("Williamsburg");
    expect(extractProfile("Williamsburg doesn't work for me, Greenpoint please", "nyc").area).toBe("Greenpoint");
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

describe("extractTargetCity", () => {
  it("reads a later non-launch city after an earlier launch city or neighborhood", () => {
    expect(extractTargetCity("I moved to Chicago and then moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I moved to Chicago and then moved to São Paulo")).toBe("São Paulo");
    expect(extractTargetCity("I moved to Williamsburg and then moved to Austin")).toBe("Austin");
    expect(extractTargetCity("visiting Brooklyn this week and visiting Austin next week")).toBe("Austin");
    expect(extractProfile("I moved to Chicago and then moved to Austin").targetCity).toBe("Austin");
  });
  it("keeps the launch-city and single-city readings", () => {
    expect(extractTargetCity("I moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I moved to Chicago")).toBeUndefined();
    expect(extractTargetCity("any events in Austin")).toBe("Austin");
  });
  it("skips a city whose move is negated in its own clause", () => {
    expect(extractTargetCity("I moved to Chicago, but I'm not moving to Austin.")).toBeUndefined();
    expect(extractProfile("I moved to Chicago, but I'm not moving to Austin.").targetCity).toBeUndefined();
  });

  it("keeps hyphenated, St./Ft. and three-word city names whole", () => {
    expect(extractTargetCity("I just moved to Winston-Salem")).toBe("Winston-Salem");
    expect(extractTargetCity("I just moved to St. Louis")).toBe("St. Louis");
    expect(extractTargetCity("I just moved to Salt Lake City")).toBe("Salt Lake City");
    expect(extractTargetCity("I just moved to Ft. Worth")).toBe("Ft. Worth");
    expect(extractTargetCity("I just moved to Austin")).toBe("Austin");
    expect(extractTargetCity("I just moved to Austin123")).toBeUndefined();
  });
});
