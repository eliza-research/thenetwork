import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("teeming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("teeming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("pulsing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pulsing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("bouncing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bouncing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("vibrating with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("vibrating with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("swelling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swelling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("teeming with my photos")).toBeUndefined();
    expect(participationCommand("pulsing with my photos")).toBeUndefined();
    expect(participationCommand("bouncing with my photos")).toBeUndefined();
    expect(participationCommand("vibrating with my photos")).toBeUndefined();
    expect(participationCommand("swelling with my photos")).toBeUndefined();
  });
});
