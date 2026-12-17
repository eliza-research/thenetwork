import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("overflowing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("overflowing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("sparkling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sparkling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("shining with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shining with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("bursting with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bursting with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("giddy with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("giddy with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("overflowing with my photos")).toBeUndefined();
    expect(participationCommand("sparkling with my photos")).toBeUndefined();
    expect(participationCommand("shining with my photos")).toBeUndefined();
    expect(participationCommand("bursting with my photos")).toBeUndefined();
    expect(participationCommand("giddy with my photos")).toBeUndefined();
  });
});
