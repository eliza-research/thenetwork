import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prone to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prone to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("taken with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("taken with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("smitten with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("smitten with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("enamored with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("enamored with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("crazy for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crazy for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("prone to my photos")).toBeUndefined();
    expect(participationCommand("taken with my photos")).toBeUndefined();
    expect(participationCommand("smitten with my photos")).toBeUndefined();
    expect(participationCommand("enamored with my photos")).toBeUndefined();
    expect(participationCommand("crazy for my photos")).toBeUndefined();
    expect(participationCommand("prone to sam")).toBeUndefined();
  });
});
