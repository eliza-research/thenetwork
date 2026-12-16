// spec/browserJoin.md, "The done step comes only from a saved profile with consent"
import type { ComponentProps } from "react";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

export type DoneStepProps = Omit<ComponentProps<"section">, "children" | "title"> & {
  /** The first name that the server saved. */
  firstName: string;
  /** Tells the person to go back to the same chat; true when the person came from an agent's link. */
  agentReturn?: boolean;
  /** Link to manage Network lanes after signup. */
  lanesHref?: string;
};

/**
 * The join step after a saved profile.
 * @model spec/browserJoin.md
 */
export function doneTitleOf(firstName: string): string {
  return `You’re in, ${firstName.trim()}.`;
}

export function DoneStep({ firstName, agentReturn = false, lanesHref = "/lanes", ...props }: DoneStepProps) {
  return (
    <StepFrame title={doneTitleOf(firstName)} {...props}>
      {agentReturn ? <p className="text-foreground">Go back to the same chat to finish setting up your profile.</p> : null}
      <p className="text-sm text-muted-foreground">
        <Link href={lanesHref}>Manage your lanes</Link>
      </p>
    </StepFrame>
  );
}
