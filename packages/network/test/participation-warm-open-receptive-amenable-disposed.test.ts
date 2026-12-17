import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("warm to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("warm to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("open to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("open to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("receptive to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("receptive to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("amenable to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amenable to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("disposed to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("disposed to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("warm to my photos")).toBeUndefined();
    expect(participationCommand("open to my photos")).toBeUndefined();
    expect(participationCommand("receptive to my photos")).toBeUndefined();
    expect(participationCommand("amenable to my photos")).toBeUndefined();
    expect(participationCommand("disposed to my photos")).toBeUndefined();
    expect(participationCommand("warm to sam")).toBeUndefined();
  });
});
