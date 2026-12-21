import type { ButtonHTMLAttributes } from "react";

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  pending?: boolean;
}

export function Button({ variant = "secondary", pending = false, disabled = false, className = "", ...props }: ButtonProps) {
  return (
    <button
      {...props}
      className={`dl-button dl-button--${variant} inline-flex items-center justify-center px-4 py-2 font-semibold ${className}`.trim()}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
    />
  );
}
