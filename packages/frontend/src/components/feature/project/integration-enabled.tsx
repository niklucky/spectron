import { useId, type ReactNode } from "react";
import { Switch } from "../../ui/switch";

/**
 * The off switch at the top of an integration's page. It applies at once:
 * off, nothing is imported, pushed or exported, and everything set up below
 * stays for when it is turned back on.
 */
export function IntegrationEnabled({
  label,
  enabled,
  disabled = false,
  onChange,
  on,
  off,
  children,
}: {
  /** Accessible name of the switch, e.g. "Jira enabled". */
  label: string;
  enabled: boolean;
  disabled?: boolean | undefined;
  onChange: (enabled: boolean) => void;
  /** What runs while it is on, and what turning it off does. */
  on: string;
  /** What is kept while it is off. */
  off: string;
  /** The outcome of the last flip. */
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-4 rounded-xl px-3 py-3 hairline">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <label htmlFor={id} className="self-start text-sm font-medium text-ink">Enabled</label>
          <span id={`${id}-about`} className="text-sm text-ink-2">{enabled ? on : off}</span>
        </div>
        <Switch id={id} describedBy={`${id}-about`} label={label} checked={enabled} disabled={disabled} onChange={onChange} />
      </div>
      {children}
    </div>
  );
}
