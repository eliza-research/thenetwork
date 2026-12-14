// spec/brandIdentity.md, "An app site never names The Network or another app"
import { type AppKey, brandFor, supportEmail } from "../../../../core/src/generated/brandIdentity.ts";
import { joinMessagePrefix } from "../../../../core/src/generated/landingEntry.ts";
import { Link } from "../../components/Link.tsx";

/** The support inbox, the one address every site names. */
export function SupportEmail() {
  return <Link href={`mailto:${supportEmail}`}>{supportEmail}</Link>;
}

/** A link to the privacy policy of the same site. */
export function PrivacyLink({ children = "privacy policy" }: { children?: string }) {
  return <Link href="/privacy">{children}</Link>;
}

export function AgePrivacy() {
  return <li><strong>Your age</strong>. You type your birth date on the signup page, or you tell us your age. If you are aged 13 to 18 at signup, we keep the verified birth date privately in our age authority to check friendship eligibility and update your age. For older members we keep the age in years. Your birth date stays out of profiles and review packets. Other members cannot see it.</li>;
}

export const teenIntroductionApproval = "Everyone involved must pass an age check on this app. Each introduction needs approval from the strict automated review or, if it is held, from a staff member.";

export function TextSignup({ app }: { app: AppKey }) {
  const brand = brandFor(app);
  return <>To start signup by text, send <strong>{joinMessagePrefix}{brand.keyword}</strong> to our number.
    {app === "Ntwrk"
      ? " You can also start with no app keyword."
      : <> You can also send <strong>{brand.keyword}</strong> or <strong>{brand.domain}</strong>.</>}
    {" "}Follow the prompts. We record your opt-in when you complete signup.</>;
}

export function ResumeTexts() {
  return <><strong>Start again:</strong> Reply <strong>START</strong> to resume only the app named in the STOP confirmation. Other apps stay stopped. If you text while stopped, you may get a reminder about how to resume.</>;
}
