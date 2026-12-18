import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cresting with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cresting with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("lapping with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lapping with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("splashing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("splashing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("roiling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("roiling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("misting with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("misting with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("cresting with my photos")).toBeUndefined();
    expect(participationCommand("lapping with my photos")).toBeUndefined();
    expect(participationCommand("splashing with my photos")).toBeUndefined();
    expect(participationCommand("roiling with my photos")).toBeUndefined();
    expect(participationCommand("misting with my photos")).toBeUndefined();
  });
});
