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

/** The lanes link target: a blank or padded href still goes to the lanes page. */
export function lanesHrefOrDefault(lanesHref: string): string {
  return lanesHref.trim() || "/lanes";
}

/**
 * The join step after a saved profile.
 * @model spec/browserJoin.md
 */
export function DoneStep({ firstName, agentReturn = false, lanesHref = "/lanes", ...props }: DoneStepProps) {
  return (
    <StepFrame title={`You’re in, ${firstName}.`} {...props}>
      {agentReturn ? <p className="text-foreground">Go back to the same chat to finish setting up your profile.</p> : null}
      <p className="text-sm text-muted-foreground">
        <Link href={lanesHrefOrDefault(lanesHref)}>Manage your lanes</Link>
      </p>
    </StepFrame>
  );
}
