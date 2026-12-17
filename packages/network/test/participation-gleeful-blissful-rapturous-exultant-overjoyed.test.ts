import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gleeful about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gleeful about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("blissful about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("blissful about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("rapturous about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rapturous about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("exultant about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("exultant about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("overjoyed with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("overjoyed with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("gleeful about my photos")).toBeUndefined();
    expect(participationCommand("blissful about my photos")).toBeUndefined();
    expect(participationCommand("rapturous about my photos")).toBeUndefined();
    expect(participationCommand("exultant about my photos")).toBeUndefined();
    expect(participationCommand("overjoyed with my photos")).toBeUndefined();
  });
});
