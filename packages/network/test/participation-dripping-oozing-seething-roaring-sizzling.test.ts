import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dripping with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dripping with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("oozing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("oozing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("seething with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("seething with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("roaring with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("roaring with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("sizzling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sizzling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("dripping with my photos")).toBeUndefined();
    expect(participationCommand("oozing with my photos")).toBeUndefined();
    expect(participationCommand("seething with my photos")).toBeUndefined();
    expect(participationCommand("roaring with my photos")).toBeUndefined();
    expect(participationCommand("sizzling with my photos")).toBeUndefined();
  });
});
