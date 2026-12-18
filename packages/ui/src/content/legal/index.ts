// spec/sitePages.md, "Every page links the privacy policy and the terms in its footer"
import type { AppKey } from "../../../../core/src/generated/brandIdentity.ts";
import type { LegalText } from "./types.ts";
import { friendshipPrivacy } from "./friendshipPrivacy.tsx";
import { friendshipTerms } from "./friendshipTerms.tsx";
import { ntwrkPrivacy } from "./ntwrkPrivacy.tsx";
import { ntwrkTerms } from "./ntwrkTerms.tsx";
import { careerPrivacy } from "./careerPrivacy.tsx";
import { careerTerms } from "./careerTerms.tsx";
import { lovePrivacy } from "./lovePrivacy.tsx";
import { loveTerms } from "./loveTerms.tsx";

export type { LegalSection, LegalText, SmsSlot, SmsTermsText } from "./types.ts";

/** The privacy policy of each site. */
export const privacyFor: Record<AppKey, LegalText> = { Ntwrk: ntwrkPrivacy, Love: lovePrivacy, Career: careerPrivacy, Friendship: friendshipPrivacy };

/** The terms of each site. */
export const termsFor: Record<AppKey, LegalText> = { Ntwrk: ntwrkTerms, Love: loveTerms, Career: careerTerms, Friendship: friendshipTerms };
