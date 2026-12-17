// spec/brandIdentity.md, "Every site uses the same parts, and only peon.biz adds the browser join flow"
import type { AppKey } from "../../../core/src/generated/brandIdentity.ts";
import type { LegalText } from "../content/legal/types.ts";
import { Prose, type ProseProps } from "./Prose.tsx";
import { SmsTerms } from "./SmsTerms.tsx";

export type LegalDocumentProps = ProseProps & {
  /** The site whose legal text this is. */
  app: AppKey;
  /** The privacy policy or the terms of the site, from `content/legal`. */
  text: LegalText;
};

/**
 * A privacy policy or the terms of one site: the title, the effective date, the opening paragraph and the sections. The text messaging section of the terms comes from `SmsTerms`.
 * Its rules come from `spec/sitePages.md`, a spec of decisions with no state of its own.
 */
export function legalHeadingOf(heading: string): string {
  return heading.trim();
}

export function LegalDocument({ app, text, ...props }: LegalDocumentProps) {
  return (
    <Prose {...props}>
      <h1>{text.title}</h1>
      <p className="text-sm text-muted-foreground">{text.effective}</p>
      <p>{text.intro}</p>
      {text.sections.map((section, index) =>
        "sms" in section ? (
          <SmsTerms key={`${legalHeadingOf(section.sms.heading)}-${index}`} app={app} text={{ ...section.sms, heading: legalHeadingOf(section.sms.heading) }} />
        ) : (
          <section key={`${legalHeadingOf(section.heading)}-${index}`}>
            {legalHeadingOf(section.heading) ? <h2>{legalHeadingOf(section.heading)}</h2> : null}
            {section.body}
          </section>
        ),
      )}
    </Prose>
  );
}
