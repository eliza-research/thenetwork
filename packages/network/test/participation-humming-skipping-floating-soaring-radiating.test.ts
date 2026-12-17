import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("humming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("humming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("skipping with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("skipping with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("floating with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("floating with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("soaring with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("soaring with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("radiating with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("radiating with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("humming with my photos")).toBeUndefined();
    expect(participationCommand("skipping with my photos")).toBeUndefined();
    expect(participationCommand("floating with my photos")).toBeUndefined();
    expect(participationCommand("soaring with my photos")).toBeUndefined();
    expect(participationCommand("radiating with my photos")).toBeUndefined();
  });
});
