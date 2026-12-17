import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("laughing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("laughing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("dancing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dancing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("singing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("singing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("smiling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("smiling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("grinning with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grinning with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("laughing with my photos")).toBeUndefined();
    expect(participationCommand("dancing with my photos")).toBeUndefined();
    expect(participationCommand("singing with my photos")).toBeUndefined();
    expect(participationCommand("smiling with my photos")).toBeUndefined();
    expect(participationCommand("grinning with my photos")).toBeUndefined();
  });
});
