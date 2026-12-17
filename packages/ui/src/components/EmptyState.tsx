import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export type EmptyStateProps = Omit<ComponentProps<"div">, "title"> & {
  /** What is missing, in a few words. */
  title: string;
  /** A picture of what is missing; decorative, so hidden from assistive technology. */
  icon?: ReactNode;
  /** The one control that fills the space, usually a `Button`. */
  children?: ReactNode;
};

/** A node as shown: a blank string renders nothing, any other node passes through. */
function isBlankEmptyStateNode(node: ReactNode): boolean {
  if (typeof node === "string") return !node.trim();
  if (Array.isArray(node)) return node.every((child: ReactNode) => isBlankEmptyStateNode(child));
  if (typeof node === "object" && node !== null && "props" in node) return isBlankEmptyStateNode((node.props as { children?: ReactNode }).children);
  return node === null || node === undefined || typeof node === "boolean";
}

export function shownEmptyStateNode(node: ReactNode): ReactNode {
  if (node === undefined) return undefined;
  return isBlankEmptyStateNode(node) ? null : node;
}

/** Stands where a list or view has nothing to show yet. */
export function EmptyState({ title, icon, className, children, ...props }: EmptyStateProps) {
  const shownIcon = shownEmptyStateNode(icon);
  const shownChildren = shownEmptyStateNode(children);
  return (
    <div className={cn("flex flex-col items-center gap-4 p-8 text-center", className)} {...props}>
      {shownIcon ? <div aria-hidden className="text-muted-foreground">{shownIcon}</div> : null}
      <p className="text-sm font-medium text-muted-foreground">{title}</p>
      {shownChildren}
    </div>
  );
}
