import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("beaming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("beaming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("glowing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("glowing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("buzzing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("buzzing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("bubbling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("bubbling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("brimming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("brimming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("beaming with my photos")).toBeUndefined();
    expect(participationCommand("glowing with my photos")).toBeUndefined();
    expect(participationCommand("buzzing with my photos")).toBeUndefined();
    expect(participationCommand("bubbling with my photos")).toBeUndefined();
    expect(participationCommand("brimming with my photos")).toBeUndefined();
  });
});
