import { privacyFor, termsFor } from "../content/legal/index.ts";
import type { ComponentMeta } from "../lib/meta.ts";
import type { LegalDocumentProps } from "./LegalDocument.tsx";

export const meta: ComponentMeta<LegalDocumentProps> = {
  args: { app: "Love", text: termsFor.Love },
  examples: {
    LovePrivacy: { app: "Love", text: privacyFor.Love },
    NetworkTerms: { app: "Ntwrk", text: termsFor.Ntwrk },
    NetworkPrivacy: { app: "Ntwrk", text: privacyFor.Ntwrk },
    FriendshipTerms: { app: "Friendship", text: termsFor.Friendship },
    FriendshipPrivacy: { app: "Friendship", text: privacyFor.Friendship },
    CareerTerms: { app: "Career", text: termsFor.Career },
    CareerPrivacy: { app: "Career", text: privacyFor.Career },
  },
};
