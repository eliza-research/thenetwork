import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prefer suggestions", () => {
  test("prefer reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prefer dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prefer work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("prefer without a category opens nothing", () => {
    expect(participationCommand("prefer my photos")).toBeUndefined();
    expect(participationCommand("prefer sam")).toBeUndefined();
  });
});
