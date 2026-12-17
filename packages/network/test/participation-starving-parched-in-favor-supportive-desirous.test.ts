import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("starving for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("starving for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("parched for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("parched for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("in favor of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("in favor of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("supportive of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("supportive of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("desirous of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("desirous of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("starving for my photos")).toBeUndefined();
    expect(participationCommand("parched for my photos")).toBeUndefined();
    expect(participationCommand("in favor of my photos")).toBeUndefined();
    expect(participationCommand("supportive of my photos")).toBeUndefined();
    expect(participationCommand("desirous of my photos")).toBeUndefined();
    expect(participationCommand("starving for sam")).toBeUndefined();
  });
});
