import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("agreeable to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("agreeable to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("sympathetic to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sympathetic to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("dedicated to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("dedicated to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("content with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("content with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("favourable to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favourable to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("agreeable to my photos")).toBeUndefined();
    expect(participationCommand("sympathetic to my photos")).toBeUndefined();
    expect(participationCommand("dedicated to my photos")).toBeUndefined();
    expect(participationCommand("content with my photos")).toBeUndefined();
    expect(participationCommand("favourable to my photos")).toBeUndefined();
  });
});
