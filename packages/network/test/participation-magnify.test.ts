import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand magnify suggestions", () => {
  test("magnify reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("magnify dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("magnify work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("magnify without a category opens nothing", () => {
    expect(participationCommand("magnify my photos")).toBeUndefined();
    expect(participationCommand("magnify sam")).toBeUndefined();
  });
});
