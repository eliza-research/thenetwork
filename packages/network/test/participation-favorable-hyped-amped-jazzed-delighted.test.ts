import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favorable to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("favorable to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("hyped for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hyped for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("amped for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amped for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("jazzed for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jazzed for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("delighted about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delighted about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("favorable to my photos")).toBeUndefined();
    expect(participationCommand("hyped for my photos")).toBeUndefined();
    expect(participationCommand("amped for my photos")).toBeUndefined();
    expect(participationCommand("jazzed for my photos")).toBeUndefined();
    expect(participationCommand("delighted about my photos")).toBeUndefined();
  });
});
