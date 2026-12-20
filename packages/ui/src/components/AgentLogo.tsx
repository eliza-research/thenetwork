// spec/landingEntry.md, "The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link"
import type { ComponentProps } from "react";
import { type AgentId, agentName } from "@thenetwork/core/rules/landingEntry";
import { agentLogoDrawings } from "../brand/agentLogos.ts";
import { cn } from "../lib/cn.ts";

export type AgentLogoProps = Omit<ComponentProps<"svg">, "children"> & {
  /** The agent whose logo to draw. */
  agent: AgentId;
};

/**
 * The monochrome logo of an agent, drawn in the current text color. Its accessible name is the agent's name; pass `aria-hidden` where a control already names the agent.
 * @model spec/landingEntry.md
 */
export function AgentLogo({ agent, className, "aria-label": ariaLabel, "aria-labelledby": labelledBy, "aria-hidden": ariaHidden, role: _role, ...props }: AgentLogoProps) {
  const drawing = agentLogoDrawings[agent];
  const hidden = ariaHidden === true || ariaHidden === "true";
  const namedBy = labelledBy?.trim() ? labelledBy : undefined;
  return (
    <svg
      viewBox={drawing.viewBox}
      fill="currentColor"
      fillRule={drawing.evenOdd ? "evenodd" : undefined}
      role={hidden ? undefined : "img"}
      aria-label={hidden || namedBy ? undefined : ariaLabel?.trim() ? ariaLabel : agentName(agent)}
      aria-labelledby={hidden ? undefined : namedBy}
      aria-hidden={hidden ? true : undefined}
      className={cn("size-5 shrink-0", className)}
      {...props}
    >
      {drawing.paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
