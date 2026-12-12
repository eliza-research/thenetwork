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
});

describe("extractCofounderDetails: non-technical is the business role, never technical", () => {
  test("a non-technical cofounder sought is business", () => {
    expect(extractCofounderDetails("I'm technical, looking for a non-technical cofounder")).toEqual({
      role: "technical",
      seekingRole: "business",
    });
    expect(extractCofounderDetails("Looking for a non-technical cofounder")).toEqual({
      seekingRole: "business",
    });
  });

  test("a non-technical founder's own role is business, in every spelling", () => {
    for (const spelling of ["non-technical", "non technical", "nontechnical", "non‑technical", "non  technical"]) {
      expect(extractCofounderDetails(`I'm a ${spelling} founder looking for a technical cofounder`)).toEqual({
        role: "business",
        seekingRole: "technical",
      });
    }
  });

  test("other non- negations of technical cues state no technical role", () => {
    expect(extractCofounderDetails("I'm a non-engineer looking for a technical cofounder")).toEqual({
      seekingRole: "technical",
    });
  });

  test("the speaker can state their role after the role they seek", () => {
    expect(extractCofounderDetails("Looking for a non-technical cofounder and I'm a developer")).toEqual({
      role: "technical",
      seekingRole: "business",
    });
    expect(extractCofounderDetails("I'm a business cofounder searching for a designer")).toEqual({
      role: "business",
      seekingRole: "design",
    });
    expect(extractCofounderDetails("I'd like a non-technical cofounder")).toEqual({ seekingRole: "business" });
  });

  test("a denied role does not replace a stated role", () => {
    expect(extractCofounderDetails("I'm a designer not an engineer, looking for a non-technical cofounder")).toEqual({
      role: "design",
      seekingRole: "business",
    });
    expect(extractCofounderDetails("I'm not looking for a technical cofounder")).toEqual({});
    expect(extractCofounderDetails("I don't want a developer, I want a designer")).toEqual({ seekingRole: "design" });
    expect(extractCofounderDetails("I want a designer not a developer")).toEqual({ seekingRole: "design" });
  });

  test("plain technical statements are unchanged", () => {
    expect(extractCofounderDetails("I'm a technical founder looking for a technical cofounder")).toEqual({
      role: "technical",
      seekingRole: "technical",
    });
  });
});
