import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand choose suggestions", () => {
  test("choose reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("choose dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("choose work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("choose without a category opens nothing", () => {
    expect(participationCommand("choose my photos")).toBeUndefined();
    expect(participationCommand("choose sam")).toBeUndefined();
  });
});
