import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Sprint, SprintBurndown } from "@spectron/shared";

const HEIGHT = 190;
const MARGIN = { top: 14, right: 64, bottom: 24, left: 30 };
const dayLabel = (date: string) =>
  new Date(`${date}T12:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
const issues = (count: number) => `${count} ${count === 1 ? "issue" : "issues"}`;
/** The smallest "round" axis top at or above the value, and the step between its ticks. */
function axis(max: number) {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find((size) => max / size <= 4) ?? Math.ceil(max / 4);
  return { top: Math.max(step, Math.ceil(max / step) * step), step };
}

/**
 * Open issues over a sprint's days as one line, next to the steady pace that
 * would finish on the planned end. Point 0 is the start; each later point is
 * the end of a day, and the line stops at today while the sprint runs.
 */
export function SprintBurndownChart({ data }: { data: SprintBurndown }) {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    setWidth(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry!.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Point 0 is the sprint's start; point i is the end of day i.
  const points = [
    { label: "Start", remaining: data.startScope as number | null, ideal: data.days[0]?.ideal === null || !data.days.length ? null : data.startScope },
    ...data.days.map((day) => ({ label: dayLabel(day.date), remaining: day.remaining, ideal: day.ideal })),
  ];
  const known = points.filter((point) => point.remaining !== null);
  const { top, step } = axis(Math.max(data.startScope, ...known.map((point) => point.remaining!), 1));
  const plot = { width: Math.max(0, width - MARGIN.left - MARGIN.right), height: HEIGHT - MARGIN.top - MARGIN.bottom };
  const x = (index: number) => MARGIN.left + (points.length > 1 ? (index / (points.length - 1)) * plot.width : 0);
  const y = (value: number) => MARGIN.top + plot.height * (1 - value / top);
  const path = (values: (number | null)[]) =>
    values.flatMap((value, index) => (value === null ? [] : [`${x(index).toFixed(1)},${y(value).toFixed(1)}`])).join(" ");
  const last = known.length - 1;
  const lastIdeal = points.reduce((found, point, index) => (point.ideal !== null ? index : found), -1);
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);
  // About one date label per 64px, always including the last day.
  const every = Math.max(1, Math.ceil((points.length - 1) / Math.max(1, Math.floor(plot.width / 64))));
  const dated = points.map((_, index) => index).filter((index) => index > 0 && ((points.length - 1 - index) % every === 0));
  // The two end labels share the right margin: when they would touch, the open count moves above.
  const idealY = lastIdeal >= 0 ? y(points[lastIdeal]!.ideal!) : null;
  let openY = last >= 0 ? y(known[last]!.remaining!) : 0;
  if (idealY !== null && lastIdeal === last && Math.abs(openY - idealY) < 13) openY = idealY - 13;
  const shown = hover === null ? null : points[hover]!;
  const summary = `Burndown: ${issues(data.startScope)} open at the start${last > 0 ? `, ${known[last]!.remaining} open at the latest point` : ""}.`;

  return (
    <div ref={frame} className="relative min-w-0">
      {width > 0 && (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          aria-labelledby={titleId}
          className="block touch-pan-y select-none"
          onPointerMove={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            const index = Math.round(((event.clientX - box.left - MARGIN.left) / Math.max(1, plot.width)) * (points.length - 1));
            setHover(Math.max(0, Math.min(points.length - 1, index)));
          }}
          onPointerLeave={() => setHover(null)}
        >
          <title id={titleId}>{summary}</title>
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={MARGIN.left} x2={MARGIN.left + plot.width} y1={y(tick)} y2={y(tick)} stroke="var(--sp-line)" strokeWidth="1" />
              <text x={MARGIN.left - 8} y={y(tick)} dy="0.32em" textAnchor="end" fontSize="11" fill="var(--sp-ink-3)" className="tabular-nums">{tick}</text>
            </g>
          ))}
          {dated.map((index) => (
            <text key={index} x={x(index)} y={HEIGHT - 6} textAnchor={index === points.length - 1 ? "end" : "middle"} fontSize="11" fill="var(--sp-ink-3)">
              {points[index]!.label}
            </text>
          ))}
          {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={MARGIN.top} y2={MARGIN.top + plot.height} stroke="var(--sp-ink-3)" strokeWidth="1" />}
          {lastIdeal > 0 && (
            <>
              <polyline points={path(points.map((point) => point.ideal))} fill="none" stroke="var(--sp-ink-3)" strokeWidth="1.5" strokeDasharray="6 4" />
              <text x={x(lastIdeal) + 8} y={idealY!} dy="0.32em" fontSize="11" fill="var(--sp-ink-3)">Ideal</text>
            </>
          )}
          <polyline points={path(points.map((point) => point.remaining))} fill="none" stroke="var(--sp-accent)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {last >= 0 && (
            <>
              <circle cx={x(last)} cy={y(known[last]!.remaining!)} r="4" fill="var(--sp-accent)" stroke="var(--sp-surface)" strokeWidth="2" />
              <text x={x(last) + 8} y={openY} dy="0.32em" fontSize="12" fontWeight="600" fill="var(--sp-ink)" className="tabular-nums">
                {known[last]!.remaining} open
              </text>
            </>
          )}
          {shown && shown.remaining !== null && hover !== last && (
            <circle cx={x(hover!)} cy={y(shown.remaining)} r="4" fill="var(--sp-accent)" stroke="var(--sp-surface)" strokeWidth="2" />
          )}
        </svg>
      )}
      {shown && (
        <div
          className="pointer-events-none absolute top-1 z-10 rounded-md bg-surface px-2 py-1.5 text-xs whitespace-nowrap shadow-md hairline"
          style={x(hover!) > width / 2 ? { right: width - x(hover!) + 10 } : { left: x(hover!) + 10 }}
        >
          <div className="text-ink-3">{shown.label}</div>
          {shown.remaining !== null && (
            <div className="flex items-center gap-1.5 text-ink">
              <span className="h-0.5 w-3 rounded-full" style={{ background: "var(--sp-accent)" }} />
              <strong className="font-semibold tabular-nums">{shown.remaining}</strong> open
            </div>
          )}
          {shown.ideal !== null && (
            <div className="flex items-center gap-1.5 text-ink-2">
              <span className="w-3 border-t border-dashed" style={{ borderColor: "var(--sp-ink-3)" }} />
              <span className="tabular-nums">{shown.ideal}</span> ideal
            </div>
          )}
        </div>
      )}
      {/* Clip the whole table, including the caption outside its grid. */}
      <div className="sr-only">
        <table>
          <caption>Open issues by day</caption>
          <thead><tr><th>Day</th><th>Open</th><th>Ideal</th></tr></thead>
          <tbody>
            {points.filter((point) => point.remaining !== null).map((point, index) => (
              <tr key={index}><td>{point.label}</td><td>{point.remaining}</td><td>{point.ideal ?? ""}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * A sprint's burndown, loaded when shown and again when `version` changes
 * (pass something that moves with the sprint's issues).
 */
export function SprintBurndownPanel({ sprint, version, load }: {
  sprint: Pick<Sprint, "id" | "state" | "endAt">;
  version: string;
  load: (sprintId: string) => Promise<SprintBurndown | null>;
}) {
  const [state, setState] = useState<{ data: SprintBurndown | null } | { error: string } | null>(null);
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let stale = false;
    latest.current(sprint.id).then(
      (data) => { if (!stale) setState({ data }); },
      (cause: unknown) => { if (!stale) setState({ error: cause instanceof Error ? cause.message : "Could not load the burndown." }); },
    );
    return () => { stale = true; };
  }, [sprint.id, version]);
  if (!state) return <p role="status" className="py-6 text-center text-sm text-ink-3">Loading the burndown…</p>;
  if ("error" in state) return <p role="alert" className="py-6 text-center text-sm text-bad">{state.error}</p>;
  const { data } = state;
  if (!data)
    return (
      <p className="py-6 text-center text-sm text-ink-3">
        {sprint.state === "planned" ? "The burndown starts when the sprint starts." : "This sprint has no start date. Set one to see its burndown."}
      </p>
    );
  if (!data.startScope && !data.added) return <p className="py-6 text-center text-sm text-ink-3">No issues in this sprint yet.</p>;
  const notes = [
    data.added ? `${issues(data.added)} added after the start.` : "",
    !sprint.endAt ? "Set an end date to see the ideal pace." : "",
    data.approximate ? "Some completion times weren’t recorded, so the last update stands in for them." : "",
  ].filter(Boolean);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <SprintBurndownChart data={data} />
      {notes.length > 0 && <p className="text-xs text-ink-3">{notes.join(" ")}</p>}
    </div>
  );
}
