import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drooling for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drooling for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("panting for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("panting for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("gasping for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gasping for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("ravenous for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ravenous for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("famished for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("famished for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("drooling for my photos")).toBeUndefined();
    expect(participationCommand("panting for my photos")).toBeUndefined();
    expect(participationCommand("gasping for my photos")).toBeUndefined();
    expect(participationCommand("ravenous for my photos")).toBeUndefined();
    expect(participationCommand("famished for my photos")).toBeUndefined();
    expect(participationCommand("drooling for sam")).toBeUndefined();
  });
});
