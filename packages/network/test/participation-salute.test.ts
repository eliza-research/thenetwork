import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand salute suggestions", () => {
  test("salute reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("salute dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("salute work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("salute without a category opens nothing", () => {
    expect(participationCommand("salute my photos")).toBeUndefined();
    expect(participationCommand("salute sam")).toBeUndefined();
  });
});
