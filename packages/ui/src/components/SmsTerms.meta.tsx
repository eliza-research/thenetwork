import { termsFor } from "../content/legal/index.ts";
import type { LegalText, SmsSlot, SmsTermsText } from "../content/legal/types.ts";
import type { ComponentMeta } from "../lib/meta.ts";
import type { SmsTermsProps } from "./SmsTerms.tsx";

const smsOf = (terms: LegalText): SmsTermsText =>
  (terms.sections.find((s): s is SmsSlot => "sms" in s) as SmsSlot).sms;

export const meta: ComponentMeta<SmsTermsProps> = {
  args: { app: "Love", text: smsOf(termsFor.Love) },
  examples: {
    Network: { app: "Ntwrk", text: smsOf(termsFor.Ntwrk) },
    Friendship: { app: "Friendship", text: smsOf(termsFor.Friendship) },
    Career: { app: "Career", text: smsOf(termsFor.Career) },
  },
  play: {
    Default: ({ canvasElement }: { canvasElement: HTMLElement }) => {
      if (!canvasElement.querySelector("#sms")) throw new Error("The section has no sms anchor.");
      if (canvasElement.querySelector('a[href="/join"]')) throw new Error("The terms link a join page that slop.date does not serve.");
    },
    Career: ({ canvasElement }: { canvasElement: HTMLElement }) => {
      if (!canvasElement.querySelector('a[href="/join"]')) throw new Error("The peon.biz terms do not link the join page.");
    },
  },
};
