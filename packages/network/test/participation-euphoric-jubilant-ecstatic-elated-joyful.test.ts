import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("euphoric with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("euphoric with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("jubilant with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("jubilant with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("ecstatic with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ecstatic with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("elated with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("elated with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("joyful with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("joyful with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("euphoric with my photos")).toBeUndefined();
    expect(participationCommand("jubilant with my photos")).toBeUndefined();
    expect(participationCommand("ecstatic with my photos")).toBeUndefined();
    expect(participationCommand("elated with my photos")).toBeUndefined();
    expect(participationCommand("joyful with my photos")).toBeUndefined();
  });
});
