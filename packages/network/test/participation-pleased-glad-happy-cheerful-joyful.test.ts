import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pleased about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pleased about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("glad about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glad about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("happy about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("happy about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("cheerful about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheerful about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("joyful about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("joyful about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("pleased about my photos")).toBeUndefined();
    expect(participationCommand("glad about my photos")).toBeUndefined();
    expect(participationCommand("happy about my photos")).toBeUndefined();
    expect(participationCommand("cheerful about my photos")).toBeUndefined();
    expect(participationCommand("joyful about my photos")).toBeUndefined();
  });
});
