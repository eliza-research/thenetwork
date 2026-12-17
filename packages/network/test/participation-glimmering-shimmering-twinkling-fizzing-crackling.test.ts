import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glimmering with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glimmering with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("shimmering with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("shimmering with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("twinkling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("twinkling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("fizzing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("fizzing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("crackling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("crackling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("glimmering with my photos")).toBeUndefined();
    expect(participationCommand("shimmering with my photos")).toBeUndefined();
    expect(participationCommand("twinkling with my photos")).toBeUndefined();
    expect(participationCommand("fizzing with my photos")).toBeUndefined();
    expect(participationCommand("crackling with my photos")).toBeUndefined();
  });
});
