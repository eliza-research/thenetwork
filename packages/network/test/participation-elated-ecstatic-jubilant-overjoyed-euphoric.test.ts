import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elated about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elated about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("ecstatic about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ecstatic about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("jubilant about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jubilant about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("overjoyed about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("overjoyed about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("euphoric about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("euphoric about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("elated about my photos")).toBeUndefined();
    expect(participationCommand("ecstatic about my photos")).toBeUndefined();
    expect(participationCommand("jubilant about my photos")).toBeUndefined();
    expect(participationCommand("overjoyed about my photos")).toBeUndefined();
    expect(participationCommand("euphoric about my photos")).toBeUndefined();
  });
});
