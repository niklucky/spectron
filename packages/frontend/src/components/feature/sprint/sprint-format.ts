import type { Sprint, SprintState } from "@spectron/shared";

export const sprintStateLabel: Record<SprintState, string> = { active: "Active", planned: "Planned", closed: "Closed" };

const day = (value: string, withYear: boolean) =>
  new Date(value).toLocaleDateString(undefined, { day: "numeric", month: "short", ...(withYear ? { year: "numeric" } : {}) });

/** "30 Nov – 4 Dec", with the year unless the sprint ends this year; empty when it has no dates. */
export function sprintPeriod(sprint: Pick<Sprint, "startAt" | "endAt">, now = new Date()): string {
  const { startAt, endAt } = sprint;
  if (!startAt && !endAt) return "";
  const last = endAt ?? startAt!;
  const withYear = new Date(last).getFullYear() !== now.getFullYear();
  if (!startAt || !endAt) return `${startAt ? "from" : "until"} ${day(last, withYear)}`;
  return `${day(startAt, false)} – ${day(endAt, withYear)}`;
}

/** `<input type="date">` value for a sprint date, in the viewer's time zone. */
export function sprintDateInput(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
/** A sprint starts at the beginning of its first day and ends at the end of its last, local time. */
export function sprintDateValue(value: string, edge: "start" | "end"): string | null {
  if (!value) return null;
  const [year, month, date] = value.split("-").map(Number);
  const result = edge === "start" ? new Date(year!, month! - 1, date!, 0, 0, 0, 0) : new Date(year!, month! - 1, date!, 23, 59, 59, 0);
  return Number.isFinite(result.getTime()) ? result.toISOString() : null;
}
