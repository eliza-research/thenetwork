import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand hop after suggestions", () => {
  test("hop after reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hop after dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("hop after work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("hop after without a category opens nothing", () => {
    expect(participationCommand("hop after my photos")).toBeUndefined();
    expect(participationCommand("hop after sam")).toBeUndefined();
  });
});
