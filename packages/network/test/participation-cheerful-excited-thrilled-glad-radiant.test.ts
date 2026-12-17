import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheerful with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cheerful with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("excited with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("excited with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("thrilled with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thrilled with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("glad with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glad with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("radiant with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("radiant with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("cheerful with my photos")).toBeUndefined();
    expect(participationCommand("excited with my photos")).toBeUndefined();
    expect(participationCommand("thrilled with my photos")).toBeUndefined();
    expect(participationCommand("glad with my photos")).toBeUndefined();
    expect(participationCommand("radiant with my photos")).toBeUndefined();
  });
});
