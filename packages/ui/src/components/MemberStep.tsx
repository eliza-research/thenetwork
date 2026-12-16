// spec/browserJoin.md, "The page shows the step that the current session allows"
import type { ComponentProps } from "react";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

export type MemberStepProps = Omit<ComponentProps<"section">, "children" | "title"> & {
  /** Link to manage Network lanes. */
  lanesHref?: string;
};

/**
 * The join step for a person who is already a member.
 * @model spec/browserJoin.md
 */
export function memberLanesHrefOf(lanesHref: string): string {
  return lanesHref.trim() || "/lanes";
}

export function MemberStep({ lanesHref = "/lanes", ...props }: MemberStepProps) {
  return (
    <StepFrame title="You're already in." {...props}>
      <p className="text-foreground">Return to your agent.</p>
      <p className="text-sm text-muted-foreground">
        <Link href={memberLanesHrefOf(lanesHref)}>Manage your lanes</Link>
      </p>
    </StepFrame>
  );
}
