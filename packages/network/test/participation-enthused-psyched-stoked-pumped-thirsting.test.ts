import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthused about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enthused about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("psyched for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("psyched for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("stoked for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stoked for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("pumped for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pumped for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("thirsting for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thirsting for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("enthused about my photos")).toBeUndefined();
    expect(participationCommand("psyched for my photos")).toBeUndefined();
    expect(participationCommand("stoked for my photos")).toBeUndefined();
    expect(participationCommand("pumped for my photos")).toBeUndefined();
    expect(participationCommand("thirsting for my photos")).toBeUndefined();
    expect(participationCommand("enthused about sam")).toBeUndefined();
  });
});
