import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("devoted to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("devoted to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("addicted to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("addicted to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("hooked on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hooked on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("drawn to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("drawn to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("inclined to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("inclined to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("devoted to my photos")).toBeUndefined();
    expect(participationCommand("addicted to my photos")).toBeUndefined();
    expect(participationCommand("hooked on my photos")).toBeUndefined();
    expect(participationCommand("drawn to my photos")).toBeUndefined();
    expect(participationCommand("inclined to my photos")).toBeUndefined();
    expect(participationCommand("devoted to sam")).toBeUndefined();
  });
});
