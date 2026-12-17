import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jonesing for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jonesing for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("hankering after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hankering after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("primed for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("primed for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("avid for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("avid for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("ardent for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ardent for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("jonesing for my photos")).toBeUndefined();
    expect(participationCommand("hankering after my photos")).toBeUndefined();
    expect(participationCommand("primed for my photos")).toBeUndefined();
    expect(participationCommand("avid for my photos")).toBeUndefined();
    expect(participationCommand("ardent for my photos")).toBeUndefined();
  });
});
