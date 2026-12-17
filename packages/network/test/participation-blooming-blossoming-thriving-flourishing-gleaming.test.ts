import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("blooming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("blooming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("blossoming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("blossoming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("thriving with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thriving with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("flourishing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("flourishing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("gleaming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gleaming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("blooming with my photos")).toBeUndefined();
    expect(participationCommand("blossoming with my photos")).toBeUndefined();
    expect(participationCommand("thriving with my photos")).toBeUndefined();
    expect(participationCommand("flourishing with my photos")).toBeUndefined();
    expect(participationCommand("gleaming with my photos")).toBeUndefined();
  });
});
