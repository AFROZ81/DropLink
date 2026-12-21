import type { HTMLAttributes } from "react";
export function Surface({ className = "", ...props }: HTMLAttributes<HTMLElement>) { return <section {...props} className={`dl-surface ${className}`.trim()} />; }
