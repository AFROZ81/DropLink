import type { HTMLAttributes } from "react";

export type AlertTone = "info" | "warning" | "error";

interface AlertProps extends HTMLAttributes<HTMLDivElement> {
  tone?: AlertTone;
  role?: "alert" | "status";
}

export function Alert({ tone = "info", role, className = "", ...props }: AlertProps) {
  return <div {...props} role={role} className={`dl-alert dl-alert--${tone} ${className}`.trim()} />;
}
