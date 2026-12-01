import type { CSSProperties } from "react";
import { issueTypeIcons, type IssueOptionKind, type IssueTrigger, type IssueTypeIcon } from "@spectron/shared";
import { Icon } from "../icon";
import { StatusDot } from "../status";
import { cn } from "../cn";

const bars = [4.5, 7.5, 10.5, 13.5];

/**
 * Urgency bars, short to tall. The first `level` bars are filled, the rest
 * are outlined, so `bars-0` is four outlines and `bars-4` four solid bars.
 */
export function PriorityIcon({
  icon,
  color,
  size = 14,
  className = "",
}: {
  icon: string;
  color?: string | null | undefined;
  size?: number | undefined;
  className?: string | undefined;
}) {
  const level = Number(/^bars-([0-4])$/.exec(icon)?.[1] ?? 0);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      aria-hidden="true"
      className={cn("shrink-0", !color && "text-ink-2", className)}
      style={color ? { color } : undefined}
    >
      {bars.map((height, index) => {
        const x = 1 + index * 3.8;
        const filled = index < level;
        return filled ? (
          <rect key={index} x={x} y={14.75 - height} width={2.6} height={height} rx={0.7} fill="currentColor" />
        ) : (
          <rect key={index} x={x + 0.5} y={15.25 - height} width={1.6} height={height - 1} rx={0.4} fill="none" stroke="currentColor" strokeWidth={1} opacity={0.75} />
        );
      })}
    </svg>
  );
}

export const isDrawnTypeIcon = (icon: string): icon is IssueTypeIcon =>
  (issueTypeIcons as readonly string[]).includes(icon);

/** An issue type's drawn icon in its color, or its emoji on a tile of that color. */
export function TypeIcon({
  icon,
  color,
  size = 14,
  className = "",
}: {
  icon: string;
  color?: string | null | undefined;
  size?: number | undefined;
  className?: string | undefined;
}) {
  if (isDrawnTypeIcon(icon))
    return (
      <span className={cn("inline-grid shrink-0 place-items-center", !color && "text-ink-2", className)} style={color ? { color } : undefined}>
        <Icon name={icon} size={size} strokeWidth={2} />
      </span>
    );
  // An emoji keeps its own colors; the chosen color tints a tile behind it.
  return (
    <span
      aria-hidden="true"
      className={cn("inline-grid shrink-0 place-items-center leading-none", color && "rounded-[4px]", className)}
      style={{
        width: size,
        height: size,
        fontSize: Math.round(size * (color ? 0.72 : 0.9)),
        ...(color ? { background: `color-mix(in srgb, ${color} 28%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 45%, transparent)` } : {}),
      } as CSSProperties}
    >
      {icon}
    </span>
  );
}

export type OptionAppearance = {
  color: string | null;
  icon?: string | null | undefined;
  trigger?: IssueTrigger | undefined;
};

/**
 * How an option shows next to its name: a state's status dot, a priority's
 * bars, a type's icon, or a colored dot. Null when there is nothing to draw.
 */
export function OptionMark({
  kind,
  option,
  size = 14,
  className = "",
}: {
  kind: IssueOptionKind;
  option: OptionAppearance;
  size?: number | undefined;
  className?: string | undefined;
}) {
  if (kind === "state")
    return <StatusDot trigger={option.trigger ?? "opened"} color={option.color} size={Math.round(size * 0.65)} className={className} />;
  if (kind === "priority" && option.icon) return <PriorityIcon icon={option.icon} color={option.color} size={size} className={className} />;
  if (kind === "type" && option.icon) return <TypeIcon icon={option.icon} color={option.color} size={size} className={className} />;
  if (!option.color) return null;
  const dot = Math.round(size * 0.55);
  return (
    <span aria-hidden="true" className={cn("inline-grid shrink-0 place-items-center", className)} style={{ width: size, height: size }}>
      <span className="rounded-full" style={{ width: dot, height: dot, background: option.color }} />
    </span>
  );
}
