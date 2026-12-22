// spec/browserJoin.md, "The done step comes only from a saved profile with consent"
import type { ComponentProps } from "react";
import { Button } from "./Button.tsx";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

export type DoneStepProps = Omit<ComponentProps<"section">, "children" | "title"> & {
  /** The first name that the server saved. */
  firstName: string;
  /** Tells the person to go back to the same chat; true when the person came from an agent's link. */
  agentReturn?: boolean;
  /** Link to manage Network lanes after signup. */
  lanesHref?: string;
  /** Link to optionally connect Gmail & Calendar after signup. */
  connectHref?: string;
};

/**
 * The join step after a saved profile.
 * @model spec/browserJoin.md
 */
export function DoneStep({ firstName, agentReturn = false, lanesHref = "/lanes", connectHref = "/connect", ...props }: DoneStepProps) {
  return (
    <StepFrame title={`You’re in, ${firstName}.`} {...props}>
      {agentReturn ? <p className="text-foreground">Go back to the same chat to finish setting up your profile.</p> : null}
      <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-4">
        <Button asChild variant="outline" className="w-full">
          <a href={connectHref}>Connect Gmail &amp; Calendar (optional)</a>
        </Button>
        <p className="text-xs text-muted-foreground">
          For sharper plans &amp; live free/busy scheduling; nothing saves until you approve it.
        </p>
      </div>
      <p className="text-sm text-muted-foreground">
        <Link href={lanesHref}>Manage your lanes</Link>
      </p>
    </StepFrame>
  );
}
