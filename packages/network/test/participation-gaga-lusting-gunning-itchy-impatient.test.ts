import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wanting phrases", () => {
  test("each phrase reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gaga about dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gaga about work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("lusting after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lusting after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("gunning for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("gunning for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("itchy for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("itchy for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
    expect(participationCommand("impatient for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("impatient for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("a wanting phrase without a category opens nothing", () => {
    expect(participationCommand("gaga about my photos")).toBeUndefined();
    expect(participationCommand("lusting after my photos")).toBeUndefined();
    expect(participationCommand("gunning for my photos")).toBeUndefined();
    expect(participationCommand("itchy for my photos")).toBeUndefined();
    expect(participationCommand("impatient for my photos")).toBeUndefined();
  });
});
