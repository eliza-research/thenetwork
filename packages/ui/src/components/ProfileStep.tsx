// spec/browserJoin.md, "The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked"
import { type ComponentProps, type FormEvent, useId } from "react";
import { ageOnDate, birthdateAccepted, type CalendarDate, calendarDateOfDay, signupClockDay } from "@thenetwork/core/rules/authorizationPages";
import type { AppKey } from "@thenetwork/core/rules/brandIdentity";
import type { DomainId } from "../../../core/src/types.ts";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Checkbox.tsx";
import { Field } from "./Field.tsx";
import { FieldError } from "./FieldError.tsx";
import { Input } from "./Input.tsx";
import { Label } from "./Label.tsx";
import { LanePicker, primaryLaneLabel, signupDefaultLanesForApp } from "./LanePicker.tsx";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

/** The fields of the profile form, as the person typed them. */
export interface ProfileValues {
  firstName: string;
  birthdate: string;
  about?: string;
  domains?: DomainId[];
  consent: boolean;
}

export type ProfileStepProps = Omit<ComponentProps<"section">, "children" | "title"> & {
  /** The entry brand that pre-selects and orders the primary lane. */
  app?: AppKey;
  values: ProfileValues;
  onValuesChange: (values: Partial<ProfileValues>) => void;
  /** The minimum join age that the age hint shows. */
  minJoinAge: number;
  /** The site's text-message consent; the page sends this exact text with the profile. */
  consentText: string;
  /** Lanes offered on this surface (defaults to all three). */
  availableLanes?: readonly DomainId[];
  /** Optional server-derived calendar day for age cutoff (falls back to client clock when omitted). */
  today?: CalendarDate;
  /** A request runs: the controls refuse input but keep focus, and the button shows its busy label. */
  loading?: boolean;
  /** Why the page did not send the profile, or why the server refused it. */
  error?: string;
  birthdateError?: string;
  /** Optional clock provider override (defaults to `Date.now`). */
  now?: () => number;
  onSubmitProfile: () => void;
};

function minorAgeFromBirthdate(text: string, today: CalendarDate): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!parts) return false;
  const birth: CalendarDate = { year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]) };
  if (!birthdateAccepted(birth, today)) return false;
  const age = ageOnDate(birth, today);
  return age >= 13 && age < 18;
}

/**
 * The join step where a person checks their first name, types their birthday, chooses Network lanes and agrees to the texts.
 * @model spec/browserJoin.md
 */
export function ProfileStep({
  app = "Career",
  values,
  onValuesChange,
  minJoinAge,
  consentText,
  availableLanes,
  today,
  loading = false,
  error,
  birthdateError,
  now,
  onSubmitProfile,
  ...props
}: ProfileStepProps) {
  const consentId = useId();
  const errorId = useId();
  const clockToday = today ?? calendarDateOfDay(signupClockDay((now ?? Date.now)()));
  const minorOnly = minJoinAge < 18 && minorAgeFromBirthdate(values.birthdate, clockToday);
  const selectedDomains = values.domains ?? signupDefaultLanesForApp(app, availableLanes);
  const startingLane = primaryLaneLabel(app);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!loading) onSubmitProfile();
  };
  return (
    <StepFrame title="Join The Network" loading={loading} {...props}>
      {startingLane ? <p className="text-sm text-muted-foreground">One Network account. Starting with {startingLane}.</p> : null}
      <form noValidate onSubmit={submit} aria-busy={loading || undefined} aria-describedby={error ? errorId : undefined} className="flex flex-col gap-4">
        <Field label="First name">
          <Input name="firstName" type="text" autoComplete="given-name" required data-focus readOnly={loading} value={values.firstName} onChange={(event) => onValuesChange({ firstName: event.target.value })} />
        </Field>
        <Field
          label="Birthday"
          description={minJoinAge >= 18
            ? `Join at ${minJoinAge}+. Matching is for adults 18 and older.`
            : `Join at ${minJoinAge}+. Matching is 18+ only, except friendship for ages 13–17.`}
          error={birthdateError}
        >
          <Input name="birthdate" type="date" autoComplete="off" required readOnly={loading} value={values.birthdate} onChange={(event) => onValuesChange({ birthdate: event.target.value })} />
        </Field>
        {app === "Ntwrk" ? (
          <p className="text-sm text-muted-foreground">
            Choose what you want introductions for. Leave all unchecked to pause introductions for now; you can change this later.
          </p>
        ) : null}
        <LanePicker
          app={app}
          availableLanes={availableLanes}
          selected={selectedDomains}
          minorOnly={minorOnly}
          loading={loading}
          onChange={(domains) => onValuesChange({ domains })}
        />
        <Field label="Profile draft (optional)" description="Paste a profile drafted in your AI chat or write a couple lines about what you're looking for. Leave out birthdays and private contact details.">
          <textarea
            name="about"
            rows={4}
            maxLength={1200}
            readOnly={loading}
            value={values.about ?? ""}
            onChange={(event) => onValuesChange({ about: event.target.value })}
            placeholder="Paste your chat-drafted profile here…"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          />
        </Field>
        <div className="flex items-start gap-3">
          <Checkbox
            id={consentId}
            name="smsConsent"
            data-consent-checkbox="true"
            required
            aria-disabled={loading || undefined}
            checked={values.consent}
            onCheckedChange={loading ? undefined : (checked) => onValuesChange({ consent: checked === true })}
            className="mt-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          />
          <Label htmlFor={consentId} className="font-normal">
            {consentText}
          </Label>
        </div>
        <p className="text-sm text-muted-foreground">
          See the <Link href="/terms#sms">text messaging terms</Link>, <Link href="/terms">terms</Link> and <Link href="/privacy">privacy policy</Link>.
        </p>
        <FieldError id={errorId}>{error}</FieldError>
        <Button type="submit" loading={loading} className="self-start">
          {loading ? "Saving…" : "Join"}
        </Button>
      </form>
    </StepFrame>
  );
}
