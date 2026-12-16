import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand push after suggestions", () => {
  test("push after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("push after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("push after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("push after without a category opens nothing", () => {
    expect(participationCommand("push after my photos")).toBeUndefined();
    expect(participationCommand("push after sam")).toBeUndefined();
  });
});
