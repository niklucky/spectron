import { Fragment, useRef, useState, type ReactNode } from "react";
import { ISSUE_SNOOZE_MAX_DAYS, type IssueSnooze } from "@spectron/shared";
import { dateLocale } from "../../../lib/date-format";
import { Menu, type MenuItem } from "../../ui/menu";
import { Dialog, DialogFooter } from "../../ui/dialog";
import { Button } from "../../ui/button";
import { Field, Input, Select } from "../../ui/input";
import { Segmented } from "../../ui/segmented";
import { cn } from "../../ui/cn";
import { Sheet, SheetItem, SheetSeparator } from "../../ui/sheet";

/** Snoozes until `until` (ISO time), or until the issue changes when null. */
export type SnoozeActions = {
  snooze: (projectId: string, id: string, until: string | null) => Promise<void>;
  unsnooze: (projectId: string, id: string) => Promise<void>;
};

const locale = () => dateLocale(typeof navigator === "undefined" ? [] : navigator.languages);
const clock = (date: Date) => date.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit" });
const weekday = (date: Date) => date.toLocaleDateString(locale(), { weekday: "short" });
const dayStart = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
const at = (base: Date, days: number, hours: number) =>
  new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, hours);

export function snoozePresets(now = new Date()) {
  const presets = [
    { label: "In 1 hour", until: new Date(now.getTime() + 3_600_000) },
    { label: "In 3 hours", until: new Date(now.getTime() + 3 * 3_600_000) },
    ...(now.getHours() < 17 ? [{ label: "This evening", until: at(now, 0, 18) }] : []),
    { label: "Tomorrow", until: at(now, 1, 9) },
    // Next Monday; a week ahead when today is Monday.
    { label: "Next week", until: at(now, ((8 - now.getDay()) % 7) || 7, 9) },
  ];
  return presets.map((preset) => ({
    ...preset,
    until: new Date(Math.floor(preset.until.getTime() / 60_000) * 60_000),
  }));
}

/** Short wake time for list rows: "18:00", "Tomorrow", "Mon", "05.12". */
export function snoozeShortLabel(snooze: IssueSnooze, now = new Date()): string {
  if (!snooze.until) return "On change";
  const until = new Date(snooze.until);
  const minutes = Math.ceil((until.getTime() - now.getTime()) / 60_000);
  if (minutes > 0 && minutes <= 60) return `${minutes}m`;
  const days = Math.round((dayStart(until) - dayStart(now)) / 86_400_000);
  if (days <= 0) return clock(until);
  if (days === 1) return "Tomorrow";
  if (days < 7) return weekday(until);
  return until.toLocaleDateString(locale(), { day: "2-digit", month: "2-digit" });
}

/** Sentence fragment after "Snoozed": "until it changes", "until tomorrow 09:00". */
export function snoozeUntilLabel(until: string | null, now = new Date()): string {
  if (!until) return "until it changes";
  const date = new Date(until);
  const days = Math.round((dayStart(date) - dayStart(now)) / 86_400_000);
  const day =
    days <= 0 ? "" :
    days === 1 ? "tomorrow " :
    days < 7 ? `${weekday(date)} ` :
    `${date.toLocaleDateString(locale(), { day: "numeric", month: "short", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) })} `;
  return `until ${day}${clock(date)}`;
}

/** The snooze choices as menu rows. Hints follow `now`; deadlines follow the time of the click. */
function snoozeItems({
  now,
  snooze,
  onSnooze,
  onUnsnooze,
  openCustom,
}: {
  now: Date;
  snooze: IssueSnooze | null;
  onSnooze: (until: string | null) => void;
  onUnsnooze: () => void;
  openCustom: () => void;
}): MenuItem[] {
  return [
    { label: "When it changes", onSelect: () => onSnooze(null) },
    ...snoozePresets(now).map((preset, index) => ({
      label: preset.label,
      hint: preset.label === "Next week" ? `${weekday(preset.until)} ${clock(preset.until)}` : clock(preset.until),
      separator: index === 0,
      onSelect: () => {
        // "In N hours" counts from the click; calendar presets keep the time shown.
        const until = preset.label.startsWith("In ")
          ? snoozePresets().find((p) => p.label === preset.label)!.until
          : preset.until;
        // A calendar preset can lapse while the menu is open: let the user pick a time.
        if (until.getTime() <= Date.now()) openCustom();
        else onSnooze(until.toISOString());
      },
    })),
    { label: "Custom…", separator: true, onSelect: openCustom },
    ...(snooze ? [{ label: "Unsnooze", icon: "close" as const, separator: true, onSelect: onUnsnooze }] : []),
  ];
}

/**
 * Clock button with the snooze choices. "When it changes" keeps the issue out
 * of Flow until someone updates it; the rest are wake-up times.
 */
export function SnoozeMenu({
  snooze,
  onSnooze,
  onUnsnooze,
  className,
  trigger,
  align = "end",
  onCustom,
}: {
  snooze: IssueSnooze | null;
  onSnooze: (until: string | null) => void;
  onUnsnooze: () => void;
  /** Opens a Custom dialog owned by a parent that outlives this control (list rows). */
  onCustom?: (() => void) | undefined;
  trigger?: ReactNode;
  className?: string | undefined;
  align?: "start" | "end";
}) {
  const [custom, setCustom] = useState(false);
  const openCustom = onCustom ?? (() => setCustom(true));
  // Hints follow the time the menu opened; deadlines follow the time of the click.
  const [openedAt, setOpenedAt] = useState(() => Date.now());
  const now = new Date(openedAt);
  const items = snoozeItems({ now, snooze, onSnooze, onUnsnooze, openCustom });
  return (
    <>
      <Menu
        compact
        trigger={trigger}
        icon="clock"
        align={align}
        label={snooze ? `Snoozed ${snoozeUntilLabel(snooze.until, now)}` : "Snooze in Flow"}
        active={!!snooze}
        className={className}
        onOpenChange={(open) => { if (open) setOpenedAt(Date.now()); }}
        items={items}
      />
      {custom && (
        <CustomSnoozeDialog
          onClose={() => setCustom(false)}
          onSnooze={(until) => {
            setCustom(false);
            onSnooze(until);
          }}
        />
      )}
    </>
  );
}

/**
 * The same choices as a sheet, for a phone, where snooze is a row in the
 * issue's menu instead of a button of its own. Closes itself after a choice.
 */
export function SnoozeSheet({
  snooze,
  onSnooze,
  onUnsnooze,
  onClose,
}: {
  snooze: IssueSnooze | null;
  onSnooze: (until: string | null) => void;
  onUnsnooze: () => void;
  onClose: () => void;
}) {
  const [custom, setCustom] = useState(false);
  const [now] = useState(() => new Date());
  // Set by a choice that goes on to the Custom dialog, so the sheet does not report itself closed.
  const wentCustom = useRef(false);
  if (custom)
    return (
      <CustomSnoozeDialog
        onClose={onClose}
        onSnooze={(until) => {
          onClose();
          onSnooze(until);
        }}
      />
    );
  const items = snoozeItems({
    now,
    snooze,
    onSnooze,
    onUnsnooze,
    openCustom: () => {
      wentCustom.current = true;
      setCustom(true);
    },
  });
  return (
    <Sheet title={snooze ? `Snoozed ${snoozeUntilLabel(snooze.until, now)}` : "Snooze in Flow"} onClose={onClose}>
      {items.map((item) => (
        <Fragment key={item.label}>
          {item.separator && <SheetSeparator />}
          <SheetItem
            label={item.label}
            icon={item.icon}
            hint={item.hint}
            onSelect={() => {
              item.onSelect();
              if (!wentCustom.current) onClose();
            }}
          />
        </Fragment>
      ))}
    </Sheet>
  );
}

const pad = (value: number) => String(value).padStart(2, "0");
const dateValue = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const timeValue = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`;
const units = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 } as const;

export function CustomSnoozeDialog({
  onClose,
  onSnooze,
}: {
  onClose: () => void;
  onSnooze: (until: string) => void;
}) {
  const [initial] = useState(() => new Date(Date.now() + 3_600_000));
  const [mode, setMode] = useState<"date" | "duration">("date");
  const [date, setDate] = useState(() => dateValue(initial));
  const [time, setTime] = useState(() => timeValue(initial));
  const [amount, setAmount] = useState("2");
  const [unit, setUnit] = useState<keyof typeof units>("hours");
  const [error, setError] = useState("");
  // Durations count from submission, so the deadline is resolved on each call.
  const resolve = () => {
    if (mode === "duration") {
      const value = Number(amount);
      return Number.isFinite(value) && value > 0 ? new Date(Date.now() + value * units[unit]) : null;
    }
    const [y, m, d] = date.split("-").map(Number);
    const [hh, mm] = time.split(":").map(Number);
    if (!y || !m || !d || hh === undefined || mm === undefined || Number.isNaN(hh) || Number.isNaN(mm)) return null;
    const local = new Date(y, m - 1, d, hh, mm);
    // A time skipped by a clock change normalizes to another hour; reject it.
    const exists = local.getFullYear() === y && local.getMonth() === m - 1 && local.getDate() === d &&
      local.getHours() === hh && local.getMinutes() === mm;
    return exists ? local : "skipped" as const;
  };
  const resolved = resolve();
  const until = resolved instanceof Date ? resolved : null;
  const submit = () => {
    const until = resolve();
    if (until === "skipped") return setError("That time is skipped by a clock change. Pick another.");
    if (!until || Number.isNaN(until.getTime())) return setError("Enter a date and time.");
    if (until.getTime() <= Date.now()) return setError("Choose a time in the future.");
    if (until.getTime() > Date.now() + ISSUE_SNOOZE_MAX_DAYS * units.days) return setError("Snooze for at most a year.");
    onSnooze(until.toISOString());
  };
  return (
    <Dialog title="Custom snooze" size="sm" onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="mb-3 text-sm text-ink-2">The issue leaves Flow until then.</p>
        <Segmented
          label="Snooze by"
          className="mb-3 flex w-full [&>button]:flex-1 [&>button]:justify-center"
          value={mode}
          onChange={(value) => { setMode(value); setError(""); }}
          options={[{ value: "date", label: "Date and time" }, { value: "duration", label: "Duration" }]}
        />
        {mode === "date" ? (
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="Date">
              <Input type="date" required value={date} min={dateValue(new Date())} onChange={(e) => { setDate(e.target.value); setError(""); }} />
            </Field>
            <Field label="Time">
              <Input type="time" required value={time} onChange={(e) => { setTime(e.target.value); setError(""); }} />
            </Field>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="For">
              <Input type="number" required min={1} step={1} inputMode="numeric" value={amount} onChange={(e) => { setAmount(e.target.value); setError(""); }} />
            </Field>
            <Field label="Unit">
              <Select value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof units)}>
                <option value="minutes">Minutes</option>
                <option value="hours">Hours</option>
                <option value="days">Days</option>
              </Select>
            </Field>
          </div>
        )}
        <p className={cn("mt-2 text-sm", error ? "text-bad" : "text-ink-3")} role={error ? "alert" : undefined}>
          {error || (until && until.getTime() > Date.now() ? `Snoozed ${snoozeUntilLabel(until.toISOString())}` : " ")}
        </p>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit">Snooze</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
