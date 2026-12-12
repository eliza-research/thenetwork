import { describe, expect, test } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("extractCofounderDetails: own role is never read from the seeking clause", () => {
  test("a bare seeking sentence states no own role", () => {
    expect(extractCofounderDetails("I'm looking for a technical cofounder")).toEqual({
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("I want a designer cofounder")).toEqual({
      seekingRole: "design",
    });
    expect(extractCofounderDetails("Looking for a product cofounder")).toEqual({
      seekingRole: "product",
    });
    expect(extractCofounderDetails("seeking a gtm cofounder")).toEqual({
      seekingRole: "gtm",
    });
  });

  test("an own role stated before the seeking clause is still read", () => {
    expect(extractCofounderDetails("I'm a technical founder looking for a designer cofounder")).toEqual({
      role: "technical",
      seekingRole: "design",
    });
    expect(extractCofounderDetails("I'm a designer looking for a technical cofounder")).toEqual({
      role: "design",
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("I'm a PM looking for a technical cofounder")).toEqual({
      role: "product",
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("I'm an engineer, looking for a generalist cofounder")).toEqual({
      role: "technical",
      seekingRole: "business",
    });
    expect(extractCofounderDetails("I bring design skills, looking for a technical cofounder")).toEqual({
      role: "design",
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("I bring backend skills and want a product cofounder")).toEqual({
      role: "technical",
      seekingRole: "product",
    });
    expect(extractCofounderDetails("As a product manager, I need a technical cofounder")).toEqual({
      role: "product",
      seekingRole: "technical",
    });
    expect(extractCofounderDetails("My background is in operations, seeking a designer")).toEqual({
      role: "ops",
      seekingRole: "design",
    });
  });

  test("other details are untouched by the fix", () => {
    expect(extractCofounderDetails("I'm a technical cofounder, full time, we launched, remote ok")).toEqual({
      role: "technical",
      commitment: "full_time",
      stage: "launched",
      remoteOk: true,
    });
    expect(extractCofounderDetails("I'm a designer, local only")).toEqual({
      role: "design",
      remoteOk: false,
    });
    expect(extractCofounderDetails("Looking for a cofounder, nights and weekends, just an idea")).toEqual({
      commitment: "nights_and_weekends",
      stage: "idea",
    });
  });

  test("a refused commitment cue is not counted", () => {
    expect(extractCofounderDetails("I can't do full time or nights and weekends, just exploring")).toEqual({
      commitment: "exploring",
    });
    expect(extractCofounderDetails("Not full time, nights and weekends for now")).toEqual({
      commitment: "nights_and_weekends",
    });
    expect(extractCofounderDetails("Full time is not possible for me")).toEqual({});
  });

  test("a refused stage cue is not counted", () => {
    expect(extractCofounderDetails("Not launched yet, just an idea")).toEqual({ stage: "idea" });
    expect(extractCofounderDetails("No revenue yet, we have a prototype")).toEqual({ stage: "prototype" });
    expect(extractCofounderDetails("Not just an idea, we launched")).toEqual({ stage: "launched" });
  });

  test("a refused remote cue reads as remote not ok, and a refused local-only does not", () => {
    expect(extractCofounderDetails("Remote is not ok for me")).toEqual({ remoteOk: false });
    expect(extractCofounderDetails("I'm not remote, same city please")).toEqual({ remoteOk: false });
    expect(extractCofounderDetails("Not local only, remote ok")).toEqual({ remoteOk: true });
  });

  test("affirmative commitment, stage and remote cues are still read", () => {
    expect(extractCofounderDetails("Full time, we launched, remote ok")).toEqual({
      commitment: "full_time",
      stage: "launched",
      remoteOk: true,
    });
  });
});
