// spec/browserJoin.md, "Only a well-formed code goes to the server, and only a verified code signs the person in"
import { Input, type InputProps } from "./Input.tsx";

export type CodeInputProps = Omit<InputProps, "type" | "inputMode" | "autoComplete">;

/** A field for a one-time code from a text, which the device can fill from the message. Name it with a `Field` or `aria-label`. */
export function codeMaxLengthOf(maxLength: number): number {
  return Number.isFinite(maxLength) && maxLength >= 1 ? Math.floor(maxLength) : 8;
}

export function CodeInput({ maxLength = 8, ...props }: CodeInputProps) {
  return <Input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={codeMaxLengthOf(maxLength)} {...props} />;
}
