import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/cn.ts";

export type CardProps = ComponentProps<"div">;
export type CardTitleProps = ComponentProps<"h3">;

/** Whether the children are only blank text (single string, array of blank strings, zero-width), so no empty surface renders. */
export function isBlankCardChildren(children: ReactNode): boolean {
  if (typeof children === "string") return !children.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  if (Array.isArray(children)) return children.length > 0 && children.every((child: ReactNode) => child === null || child === undefined || typeof child === "boolean" || isBlankCardChildren(child));
  return false;
}

/** A surface that groups what belongs to one thing. */
export function Card({ className, children, ...props }: CardProps) {
  if (isBlankCardChildren(children)) return null;
  return (
    <div className={cn("flex flex-col gap-4 rounded-lg border border-border bg-card p-6 text-card-foreground shadow-sm", className)} {...props}>
      {children}
    </div>
  );
}

/** The name of what a `Card` holds. */
export function CardTitle({ className, ...props }: CardTitleProps) {
  return <h3 className={cn("text-base leading-none font-semibold", className)} {...props} />;
}

/** The actions of a `Card`, in a row at its end. */
export function CardFooter({ className, ...props }: CardProps) {
  return <div className={cn("flex items-center justify-end gap-2", className)} {...props} />;
}
