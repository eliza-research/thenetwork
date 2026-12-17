import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delighted with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delighted with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("pleased with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pleased with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("happy with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("happy with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("proud of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("proud of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("merry about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("merry about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("delighted with my photos")).toBeUndefined();
    expect(participationCommand("pleased with my photos")).toBeUndefined();
    expect(participationCommand("happy with my photos")).toBeUndefined();
    expect(participationCommand("proud of my photos")).toBeUndefined();
    expect(participationCommand("merry about my photos")).toBeUndefined();
  });
});
