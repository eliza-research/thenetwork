import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aching for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aching for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("mesmerized by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mesmerized by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("enchanted by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enchanted by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("charmed by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("charmed by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("delighted by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delighted by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("aching for my photos")).toBeUndefined();
    expect(participationCommand("mesmerized by my photos")).toBeUndefined();
    expect(participationCommand("enchanted by my photos")).toBeUndefined();
    expect(participationCommand("charmed by my photos")).toBeUndefined();
    expect(participationCommand("delighted by my photos")).toBeUndefined();
    expect(participationCommand("aching for sam")).toBeUndefined();
  });
});
