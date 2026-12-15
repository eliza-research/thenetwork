import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand request suggestions", () => {
  test("request reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("request dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("request work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("request without a category opens nothing", () => {
    expect(participationCommand("request my photos")).toBeUndefined();
    expect(participationCommand("request sam")).toBeUndefined();
  });
});
