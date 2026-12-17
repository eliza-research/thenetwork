import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("churning with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("churning with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("gushing with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gushing with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("cascading with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cascading with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("rippling with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rippling with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("foaming with dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("foaming with work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("churning with my photos")).toBeUndefined();
    expect(participationCommand("gushing with my photos")).toBeUndefined();
    expect(participationCommand("cascading with my photos")).toBeUndefined();
    expect(participationCommand("rippling with my photos")).toBeUndefined();
    expect(participationCommand("foaming with my photos")).toBeUndefined();
  });
});
