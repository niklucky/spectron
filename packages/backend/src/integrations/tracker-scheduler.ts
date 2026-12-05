import type { TrackerService } from "./tracker";

export function startTrackerScheduler(tracker: TrackerService) {
  let stopped = false;
  let active: Promise<void> | undefined;
  const poll = () => {
    if (stopped || active) return;
    active = tracker.runScheduledImports(() => stopped)
      .catch(() => console.error("Yandex Tracker scheduler poll failed."))
      .finally(() => { active = undefined; });
  };
  const timer = setInterval(poll, 5_000);
  timer.unref();
  poll();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await active;
  };
}
