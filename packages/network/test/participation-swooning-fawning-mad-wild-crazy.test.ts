import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swooning over dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("swooning over work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("fawning over dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fawning over work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("mad about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("mad about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("wild about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wild about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("crazy about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("swooning over my photos")).toBeUndefined();
    expect(participationCommand("fawning over my photos")).toBeUndefined();
    expect(participationCommand("mad about my photos")).toBeUndefined();
    expect(participationCommand("wild about my photos")).toBeUndefined();
    expect(participationCommand("crazy about my photos")).toBeUndefined();
    expect(participationCommand("swooning over sam")).toBeUndefined();
  });
});
