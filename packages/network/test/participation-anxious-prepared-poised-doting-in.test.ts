import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("anxious for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("anxious for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("prepared for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prepared for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("poised for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("poised for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("doting on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("doting on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("in love with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("in love with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("anxious for my photos")).toBeUndefined();
    expect(participationCommand("prepared for my photos")).toBeUndefined();
    expect(participationCommand("poised for my photos")).toBeUndefined();
    expect(participationCommand("doting on my photos")).toBeUndefined();
    expect(participationCommand("in love with my photos")).toBeUndefined();
  });
});
