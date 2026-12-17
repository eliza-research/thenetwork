import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("growing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("growing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("expanding with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("expanding with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("surging with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("surging with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("streaming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("streaming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("pouring with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pouring with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("growing with my photos")).toBeUndefined();
    expect(participationCommand("expanding with my photos")).toBeUndefined();
    expect(participationCommand("surging with my photos")).toBeUndefined();
    expect(participationCommand("streaming with my photos")).toBeUndefined();
    expect(participationCommand("pouring with my photos")).toBeUndefined();
  });
});
