import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("heaving with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("heaving with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("twirling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("twirling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("glittering with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glittering with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("drizzling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drizzling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("glistening with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glistening with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("heaving with my photos")).toBeUndefined();
    expect(participationCommand("twirling with my photos")).toBeUndefined();
    expect(participationCommand("glittering with my photos")).toBeUndefined();
    expect(participationCommand("drizzling with my photos")).toBeUndefined();
    expect(participationCommand("glistening with my photos")).toBeUndefined();
  });
});
