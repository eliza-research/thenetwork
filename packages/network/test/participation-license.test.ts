import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand license suggestions", () => {
  test("license reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("license dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("license work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("license without a category opens nothing", () => {
    expect(participationCommand("license my photos")).toBeUndefined();
    expect(participationCommand("license sam")).toBeUndefined();
  });
});
