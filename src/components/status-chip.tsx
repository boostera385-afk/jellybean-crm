// Status chips and bars in the colours of src/lib/status-tones.ts.
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { TONE_BARS, TONE_CLASSES, type Tone } from "@/lib/status-tones";
import { cn } from "@/lib/utils";

export function StatusChip({
  tone,
  icon: Icon,
  spin,
  title,
  className,
  children,
}: {
  tone: Tone;
  icon?: LucideIcon;
  spin?: boolean;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex w-fit items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium",
        TONE_CLASSES[tone],
        className,
      )}
    >
      {Icon && (
        <Icon className={cn("h-3 w-3 shrink-0", spin && "motion-safe:animate-spin")} aria-hidden />
      )}
      {children}
    </span>
  );
}

/** A thin bar; `label` is read out by screen readers. */
export function ToneBar({
  value,
  tone,
  label,
  className,
}: {
  value: number;
  tone: Tone;
  label: string;
  className?: string;
}) {
  const percent = Math.min(100, Math.max(0, Math.round(value)));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent}
      aria-valuemin={0}
      aria-valuemax={100}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-muted", className)}
    >
      <div
        className={cn("h-full rounded-full transition-[width] duration-500", TONE_BARS[tone])}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
