import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thrilled by dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thrilled by work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("excited about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("excited about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("pumped about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pumped about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("stoked about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stoked about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("psyched about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("psyched about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("thrilled by my photos")).toBeUndefined();
    expect(participationCommand("excited about my photos")).toBeUndefined();
    expect(participationCommand("pumped about my photos")).toBeUndefined();
    expect(participationCommand("stoked about my photos")).toBeUndefined();
    expect(participationCommand("psyched about my photos")).toBeUndefined();
    expect(participationCommand("thrilled by sam")).toBeUndefined();
  });
});
