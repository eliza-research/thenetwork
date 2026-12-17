import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("all for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("all for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("game for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("game for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("ready for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ready for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("keen for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("keen for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("eager for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("eager for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("all for my photos")).toBeUndefined();
    expect(participationCommand("game for my photos")).toBeUndefined();
    expect(participationCommand("ready for my photos")).toBeUndefined();
    expect(participationCommand("keen for my photos")).toBeUndefined();
    expect(participationCommand("eager for my photos")).toBeUndefined();
    expect(participationCommand("all for sam")).toBeUndefined();
  });
});
