import { clearAllMocks, expect, fn, userEvent, within } from "storybook/test";
import type { ComponentMeta } from "../lib/meta.ts";
import { type LanePickerProps, MINOR_LANE_NOTE } from "./LanePicker.tsx";

export const meta: ComponentMeta<LanePickerProps> = {
  args: {
    app: "Peon",
    selected: ["business"],
    onChange: fn(),
  },
  examples: {
    "Slop default": { app: "Slop", selected: ["dating"] },
    "Friends default": { app: "Friends", selected: ["friendship"] },
    "Network default": { app: "Ntwrk", selected: ["friendship", "dating", "business"] },
    "Minor (13-17)": { app: "Peon", selected: ["friendship"], minorOnly: true },
    "OpenAI non-dating surface": { app: "Peon", selected: ["business"], availableLanes: ["friendship", "business"] },
    Loading: { app: "Peon", selected: ["business"], loading: true },
  },
  play: {
    Default: async ({ args, canvasElement }: { args: LanePickerProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const canvas = within(canvasElement);
      const boxes = canvas.getAllByRole<HTMLInputElement>("checkbox");
      await expect(boxes.map((box) => box.value)).toEqual(["business", "friendship", "dating"]);
      await expect(boxes[0].checked).toBe(true);
      await expect(boxes[1].checked).toBe(false);
      await expect(boxes[2].checked).toBe(false);
      await userEvent.click(boxes[1]);
      await expect(args.onChange).toHaveBeenCalledWith(["business", "friendship"]);
    },
    "Minor (13-17)": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const canvas = within(canvasElement);
      const work = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="business"]')!;
      const dating = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="dating"]')!;
      const friends = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await expect(work.disabled).toBe(true);
      await expect(work.checked).toBe(false);
      await expect(dating.disabled).toBe(true);
      await expect(dating.checked).toBe(false);
      await expect(friends.disabled).toBe(false);
      await expect(friends.checked).toBe(true);
      await expect(canvas.getByText(MINOR_LANE_NOTE)).toBeTruthy();
    },
    "OpenAI non-dating surface": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      await expect(canvasElement.querySelector('[data-lane-checkbox="dating"]')).toBeNull();
      await expect(canvasElement.querySelector('[data-lane-checkbox="business"]')).toBeTruthy();
      await expect(canvasElement.querySelector('[data-lane-checkbox="friendship"]')).toBeTruthy();
    },
    Loading: async ({ args, canvasElement }: { args: LanePickerProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const friends = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await userEvent.click(friends);
      await expect(args.onChange).not.toHaveBeenCalled();
      await expect(friends.getAttribute("aria-disabled")).toBe("true");
    },
  },
};
