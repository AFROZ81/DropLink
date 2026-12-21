interface ProgressIndicatorProps {
  label: string;
  value: number;
  max?: number;
  className?: string;
}

export function ProgressIndicator({ label, value, max = 100, className = "" }: ProgressIndicatorProps) {
  const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
  const safeValue = Number.isFinite(value) ? Math.max(0, Math.min(safeMax, value)) : 0;
  const percentage = (safeValue / safeMax) * 100;

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={safeValue}
      className={`dl-progress-track ${className}`.trim()}
    >
      <div className="dl-progress-fill" style={{ width: `${percentage}%` }} />
    </div>
  );
}
