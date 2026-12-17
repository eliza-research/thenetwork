import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pulsating with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pulsating with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("throbbing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("throbbing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("blazing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("blazing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("simmering with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("simmering with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("swirling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swirling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("pulsating with my photos")).toBeUndefined();
    expect(participationCommand("throbbing with my photos")).toBeUndefined();
    expect(participationCommand("blazing with my photos")).toBeUndefined();
    expect(participationCommand("simmering with my photos")).toBeUndefined();
    expect(participationCommand("swirling with my photos")).toBeUndefined();
  });
});
