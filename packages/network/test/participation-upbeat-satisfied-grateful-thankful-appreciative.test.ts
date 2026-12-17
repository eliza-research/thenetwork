import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("upbeat about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("upbeat about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("satisfied with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("satisfied with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("grateful for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grateful for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("thankful for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("thankful for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("appreciative of dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("appreciative of work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("upbeat about my photos")).toBeUndefined();
    expect(participationCommand("satisfied with my photos")).toBeUndefined();
    expect(participationCommand("grateful for my photos")).toBeUndefined();
    expect(participationCommand("thankful for my photos")).toBeUndefined();
    expect(participationCommand("appreciative of my photos")).toBeUndefined();
  });
});
