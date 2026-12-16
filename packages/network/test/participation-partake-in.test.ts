import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand partake in suggestions", () => {
  test("partake in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("partake in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("partake in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("partake in without a category opens nothing", () => {
    expect(participationCommand("partake in my photos")).toBeUndefined();
    expect(participationCommand("partake in sam")).toBeUndefined();
  });
});
