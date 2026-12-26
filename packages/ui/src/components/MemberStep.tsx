// spec/browserJoin.md, "The page shows the step that the current session allows"
import type { ComponentProps } from "react";
import { Link } from "./Link.tsx";
import { StepFrame } from "./StepFrame.tsx";

export type MemberStepProps = Omit<ComponentProps<"section">, "children" | "title"> & {
  /** Link to manage Network lanes. */
  lanesHref?: string;
  /** Link to optionally connect Gmail & Calendar. */
  connectHref?: string;
};

/**
 * The join step for a person who is already a member.
 * @model spec/browserJoin.md
 */
export function MemberStep({ lanesHref = "/lanes", connectHref = "/connect", ...props }: MemberStepProps) {
  return (
    <StepFrame title="You're already in." {...props}>
      <p className="text-foreground">Return to your agent.</p>
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
        <Link href={connectHref}>Connect Gmail &amp; Calendar</Link>
        <Link href={lanesHref}>Manage your lanes</Link>
      </p>
    </StepFrame>
  );
}
