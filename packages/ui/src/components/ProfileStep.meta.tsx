import { clearAllMocks, expect, fireEvent, userEvent, within } from "storybook/test";
import type { ComponentMeta } from "../lib/meta.ts";
import { MINOR_LANE_NOTE } from "./LanePicker.tsx";
import type { ProfileStepProps } from "./ProfileStep.tsx";

const consentText =
  "I agree to receive recurring text messages from peon.biz at this number: questions about work or hiring, matching updates, introductions I agree to, and scheduling reminders. Message frequency varies. Message and data rates may apply. Reply STOP to stop and HELP for help. Consent is not a condition of any purchase.";

const consentCheckbox = (canvasElement: HTMLElement) =>
  within(canvasElement).getByRole("checkbox", { name: /agree to receive recurring text messages/i });

const storyToday = { year: 2026, month: 12, day: 4 };
const minorBirthdate = "2010-06-15";

export const meta: ComponentMeta<ProfileStepProps> = {
  args: { app: "Peon", values: { firstName: "", birthdate: "", domains: ["business"], consent: false }, minJoinAge: 13, consentText, today: storyToday },
  examples: {
    Prefilled: { values: { firstName: "Ana", birthdate: "", domains: ["business"], consent: false } },
    "Multi-lane": { values: { firstName: "Ana", birthdate: "1996-03-14", domains: ["business", "friendship"], consent: false } },
    "Minor (13-17)": { values: { firstName: "Sam", birthdate: minorBirthdate, domains: ["business", "friendship"], consent: false } },
    "Birthday refused": { values: { firstName: "Ana", birthdate: "", domains: ["business"], consent: true }, birthdateError: "Enter your birthday. It must be a real date, not after today." },
  },
  play: {
    Prefilled: async ({ args, canvasElement }: { args: ProfileStepProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const canvas = within(canvasElement);
      await expect(canvas.getByRole<HTMLInputElement>("textbox", { name: "First name" }).value).toBe("Ana");
      const birthday = canvas.getByLabelText<HTMLInputElement>("Birthday");
      await expect(birthday.getAttribute("type")).toBe("date");
      await expect(birthday.getAttribute("name")).toBe("birthdate");
      await expect(birthday.value).toBe("");
      await expect(canvasElement.querySelector("input[name=age]")).toBeNull();
      await fireEvent.change(birthday, { target: { value: "1996-03-14" } });
      await expect(args.onValuesChange).toHaveBeenCalledWith({ birthdate: "1996-03-14" });
      const friendsLane = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await userEvent.click(friendsLane);
      await expect(args.onValuesChange).toHaveBeenCalledWith({ domains: ["business", "friendship"] });
      const consent = consentCheckbox(canvasElement);
      await expect(consent.getAttribute("data-consent-checkbox")).toBe("true");
      await userEvent.click(consent);
      await expect(args.onValuesChange).toHaveBeenCalledWith({ consent: true });
      await userEvent.click(canvas.getByRole("button", { name: "Join" }));
      await expect(args.onSubmitProfile).toHaveBeenCalled();
    },
    "Minor (13-17)": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const work = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="business"]')!;
      const dating = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="dating"]')!;
      const friends = canvasElement.querySelector<HTMLInputElement>('[data-lane-checkbox="friendship"]')!;
      await expect(work.disabled).toBe(true);
      await expect(work.checked).toBe(false);
      await expect(dating.disabled).toBe(true);
      await expect(dating.checked).toBe(false);
      await expect(friends.disabled).toBe(false);
      await expect(friends.checked).toBe(true);
      await expect(within(canvasElement).getByText(MINOR_LANE_NOTE)).toBeTruthy();
    },
    Loading: async ({ args, canvasElement }: { args: ProfileStepProps; canvasElement: HTMLElement }) => {
      clearAllMocks();
      const consent = consentCheckbox(canvasElement);
      await userEvent.click(consent);
      await userEvent.keyboard(" ");
      await expect(args.onValuesChange).not.toHaveBeenCalled();
      await expect(consent.getAttribute("aria-disabled")).toBe("true");
      await expect(document.activeElement).toBe(consent);
    },
    "Birthday refused": async ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const birthday = within(canvasElement).getByLabelText<HTMLInputElement>("Birthday");
      await expect(birthday.value).toBe("");
      await expect(birthday.getAttribute("aria-invalid")).toBe("true");
      const errorId = birthday.getAttribute("aria-describedby")?.split(" ").find((id) => id.endsWith("-error"));
      await expect(errorId && canvasElement.querySelector(`[id="${errorId}"]`)?.textContent).toBe("Enter your birthday. It must be a real date, not after today.");
    },
    Error: ({ canvasElement }: { canvasElement: HTMLElement }) => {
      const form = canvasElement.querySelector("form");
      const error = within(canvasElement).getByRole("alert");
      return expect(form?.getAttribute("aria-describedby")).toBe(error.id);
    },
  },
};
