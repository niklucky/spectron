import { issueTimestamp, trackerTimingFields, validateIssueTiming } from "@spectron/shared";
import { IssueInputError } from "../issues";
import { minutesToIsoDuration, type YTIssue } from "./yandex-client";

type TrackerTimingField = keyof typeof trackerTimingFields;
type IssueTiming = { estimateTime: number | null; startAt: string | null; finishAt: string | null };

export const trackerTimingKeys = Object.keys(trackerTimingFields) as TrackerTimingField[];

const hour = 3600;
const workday = 8 * hour;
const workweek = 5 * workday;
const estimateUnits = { d: workday, h: hour, m: 60 } as const;

export function parseTrackerDuration(value: string) {
  const iso = /^P(?=\d|T\d)(?:0+Y)?(?:0+M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(value);
  if (!iso) return undefined;
  const [, weeks = "0", days = "0", hours = "0", minutes = "0", seconds = "0"] = iso;
  const total = Number(weeks) * workweek + Number(days) * workday + Number(hours) * hour + Number(minutes) * 60 + Number(seconds);
  return Number.isInteger(total) && total <= 2147483647 ? total : undefined;
}

function parseEstimate(value: YTIssue["estimation"]) {
  if (value == null) return null;
  const short = /^(\d+)([dhm])$/i.exec(value);
  if (!short) return parseTrackerDuration(value);
  const seconds = Number(short[1]) * estimateUnits[short[2]!.toLowerCase() as keyof typeof estimateUnits];
  return Number.isInteger(seconds) && seconds <= 2147483647 ? seconds : undefined;
}

function importEstimate(value: YTIssue["estimation"]) {
  const seconds = parseEstimate(value);
  if (seconds === undefined) throw new IssueInputError("Tracker returned an invalid estimate.");
  return seconds;
}

function deadlineDate(value: YTIssue["deadline"]) {
  return typeof value === "object" && value !== null ? value.date : value;
}

function importDate(value: string | null | undefined, field: string) {
  if (value == null) return null;
  if (typeof value !== "string") throw new IssueInputError(`Tracker returned an invalid ${field}.`);
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value) || !Number.isFinite(Date.parse(value)) || issueTimestamp(day)?.slice(0, 10) !== day)
    throw new IssueInputError(`Tracker returned an invalid ${field}.`);
  return issueTimestamp(day);
}

export function importTrackerTiming(
  remote: YTIssue,
  mappings: Record<string, string | null>,
  current?: IssueTiming,
  fillBlanks = false,
): IssueTiming {
  const estimateTime = current?.estimateTime ?? null;
  const startAt = issueTimestamp(current?.startAt);
  const finishAt = issueTimestamp(current?.finishAt);
  const dates = {
    startAt: mappings.start || (fillBlanks && startAt) ? startAt : importDate(remote.start, "start date"),
    finishAt: mappings.deadline || (fillBlanks && finishAt) ? finishAt : importDate(deadlineDate(remote.deadline), "due date"),
  };
  const sameDay = (a: string | null, b: string | null) => a?.slice(0, 10) === b?.slice(0, 10);
  const timing = {
    estimateTime: mappings.estimation || (fillBlanks && estimateTime !== null) ? estimateTime : importEstimate(remote.estimation),
    startAt: sameDay(dates.startAt, startAt) ? startAt : dates.startAt,
    finishAt: sameDay(dates.finishAt, finishAt) ? finishAt : dates.finishAt,
  };
  // Keep the time of day unless it would reverse the imported dates.
  // While filling blanks, leave local dates alone if the combination is invalid.
  if (timing.startAt && timing.finishAt && timing.startAt > timing.finishAt) {
    Object.assign(timing, fillBlanks ? { startAt, finishAt } : dates);
  }
  try {
    validateIssueTiming(timing);
  } catch (error) {
    throw new IssueInputError(error instanceof Error ? error.message : "Invalid Tracker issue timing.");
  }
  return timing;
}

export function exportTrackerTiming(issue: IssueTiming): Record<TrackerTimingField, string | null> {
  const { estimateTime } = issue;
  return {
    estimation: estimateTime === null ? null : estimateTime % 60 === 0 ? minutesToIsoDuration(estimateTime / 60) : `PT${estimateTime}S`,
    start: issueTimestamp(issue.startAt)?.slice(0, 10) ?? null,
    deadline: issueTimestamp(issue.finishAt)?.slice(0, 10) ?? null,
  };
}

export function trackerTimingValue(remote: YTIssue, key: TrackerTimingField) {
  if (key === "estimation") return parseEstimate(remote.estimation) ?? remote.estimation ?? null;
  return (key === "deadline" ? deadlineDate(remote.deadline) : remote.start)?.slice(0, 10) ?? null;
}
