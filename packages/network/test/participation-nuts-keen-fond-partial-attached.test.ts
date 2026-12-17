import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("nuts about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("keen on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("keen on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("fond of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fond of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("partial to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("partial to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("attached to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("attached to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("nuts about my photos")).toBeUndefined();
    expect(participationCommand("keen on my photos")).toBeUndefined();
    expect(participationCommand("fond of my photos")).toBeUndefined();
    expect(participationCommand("partial to my photos")).toBeUndefined();
    expect(participationCommand("attached to my photos")).toBeUndefined();
    expect(participationCommand("nuts about sam")).toBeUndefined();
  });
});
