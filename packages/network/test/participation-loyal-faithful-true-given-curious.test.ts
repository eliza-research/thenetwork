import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("loyal to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("loyal to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("faithful to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("faithful to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("true to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("true to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("given to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("given to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("curious about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("curious about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("loyal to my photos")).toBeUndefined();
    expect(participationCommand("faithful to my photos")).toBeUndefined();
    expect(participationCommand("true to my photos")).toBeUndefined();
    expect(participationCommand("given to my photos")).toBeUndefined();
    expect(participationCommand("curious about my photos")).toBeUndefined();
    expect(participationCommand("loyal to sam")).toBeUndefined();
  });
});
