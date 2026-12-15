import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand start suggestions", () => {
  test("start reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("start work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("start without a category opens nothing", () => {
    expect(participationCommand("start my photos")).toBeUndefined();
    expect(participationCommand("start sam")).toBeUndefined();
  });
});
