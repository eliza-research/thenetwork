// spec/browserJoin.md, "The page sends the profile only with a name, a real birthday that is not after today and the text consent ticked"
import { type ComponentProps, type FormEvent, useId } from "react";
import { ageOnDate, birthdateAccepted, type CalendarDate, calendarDateOfDay, signupClockDay } from "../../../core/src/generated/authorizationPages.ts";
import { joinableAge, matchableAge } from "../../../core/src/generated/memberAge.ts";
import type { AppKey } from "../../../core/src/generated/brandIdentity.ts";
import type { DomainId } from "../../../core/src/types.ts";
import { Button } from "./Button.tsx";
import { Checkbox } from "./Checkbox.tsx";
import { Field } from "./Field.tsx";
import { FieldError } from "./FieldError.tsx";
import { Input } from "./Input.tsx";
import { Label } from "./Label.tsx";
import { defaultLanesForApp, LanePicker, primaryLaneLabel } from "./LanePicker.tsx";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

/** The fields of the profile form, as the person typed them. */
export interface ProfileValues {
  firstName: string;
  birthdate: string;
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

function profileAge(text: string, today: CalendarDate): number | undefined {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!parts) return undefined;
  const birth: CalendarDate = { year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]) };
  return birthdateAccepted(birth, today) ? ageOnDate(birth, today) : undefined;
}

/**
 * The join step where a person checks their first name, types their birthday, chooses Network lanes and agrees to the texts.
 * @model spec/browserJoin.md
 */
export function ProfileStep({
  app = "Peon",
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
  const age = profileAge(values.birthdate, clockToday);
  const offerLanes = age === undefined || joinableAge(age);
  const minorOnly = age !== undefined && !matchableAge(age);
  const selectedDomains = values.domains ?? defaultLanesForApp(app, availableLanes);
  const startingLane = !offerLanes || (minorOnly && app !== "Friends") ? undefined : primaryLaneLabel(app);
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
        <Field label="Birthday" description={`Join at ${minJoinAge}+. Work introductions are for ages 18+. People aged 13–17 can choose the separate Friends lane.`} error={birthdateError}>
          <Input name="birthdate" type="date" autoComplete="off" required readOnly={loading} value={values.birthdate} onChange={(event) => onValuesChange({ birthdate: event.target.value })} />
        </Field>
        {offerLanes ? <LanePicker
          app={app}
          availableLanes={availableLanes}
          selected={selectedDomains}
          minorOnly={minorOnly}
          loading={loading}
          onChange={(domains) => onValuesChange({ domains })}
        /> : null}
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
