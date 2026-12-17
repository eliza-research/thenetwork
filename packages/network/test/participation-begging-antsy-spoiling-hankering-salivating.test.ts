import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begging for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("begging for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("antsy for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("antsy for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("spoiling for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("spoiling for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("hankering for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hankering for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("salivating for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("salivating for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("begging for my photos")).toBeUndefined();
    expect(participationCommand("antsy for my photos")).toBeUndefined();
    expect(participationCommand("spoiling for my photos")).toBeUndefined();
    expect(participationCommand("hankering for my photos")).toBeUndefined();
    expect(participationCommand("salivating for my photos")).toBeUndefined();
    expect(participationCommand("begging for sam")).toBeUndefined();
  });
});
