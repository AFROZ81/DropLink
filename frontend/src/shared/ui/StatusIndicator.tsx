export type StatusTone = "success" | "warning" | "error" | "info" | "neutral";

export function StatusIndicator({ label, tone = "neutral", className = "" }: { label: string; tone?: StatusTone; className?: string }) {
  return (
    <span className={`dl-status-indicator dl-status-indicator--${tone} ${className}`.trim()}>
      <span className="dl-status-indicator__mark" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
