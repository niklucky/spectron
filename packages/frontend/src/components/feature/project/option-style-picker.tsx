import { useState, type ReactNode } from "react";
import {
  isEmojiIcon,
  issueTypeIcons,
  optionColors,
  priorityColors,
  priorityIcons,
  type IssueOptionKind,
  type IssueTrigger,
} from "@spectron/shared";
import { cn } from "../../ui/cn";
import { Icon } from "../../ui/icon";
import { OptionMark, PriorityIcon, TypeIcon } from "../../ui/option";
import { Popover } from "../../ui/popover";
import { statusColor } from "../../ui/status";

export type OptionStyle = { color: string | null; icon: string | null };

const emojis = ["🐛", "✨", "✅", "📖", "⚡", "🔧", "🧪", "🚩", "📚", "❓", "🚀", "🎨", "🔥", "💡", "📝", "🔒", "📈", "🧹", "🎯", "📦"];
const cell = "inline-grid size-6 place-items-center rounded-md transition-colors hover:bg-surface-3 aria-checked:bg-surface-3 aria-checked:ring-1 aria-checked:ring-line-2";
const hex = /^#[0-9a-fA-F]{6}$/;

/**
 * The option's mark as a button: a state's dot, a priority's bars, a type's
 * icon or a tag's color. Opens the choices that suit its kind; each pick
 * calls `onChange` at once.
 */
export function OptionStylePicker({
  kind,
  name,
  value,
  trigger,
  disabled = false,
  onChange,
}: {
  kind: IssueOptionKind;
  /** The option's name, for labels. */
  name: string;
  value: OptionStyle;
  /** A state's workflow type; draws its default color. */
  trigger?: IssueTrigger | undefined;
  disabled?: boolean | undefined;
  onChange: (next: OptionStyle) => void;
}) {
  const what = kind === "priority" ? "urgency icon" : kind === "type" ? "icon" : "color";
  const named = name.trim() ? `${name.trim()} ` : "";
  const mark = <OptionMark kind={kind} option={{ ...value, trigger }} size={kind === "state" || kind === "tag" ? 16 : 15} />;
  const empty = kind === "priority" || kind === "type" ? !value.icon && !value.color : false;
  const set = (patch: Partial<OptionStyle>) => onChange({ ...value, ...patch });
  return (
    <Popover
      label={`Choose ${named}${what}`}
      triggerTitle={`Change ${what}`}
      disabled={disabled}
      width={kind === "priority" ? 196 : 276}
      triggerClassName="inline-grid size-7 shrink-0 place-items-center rounded-md transition-colors hover:not-disabled:bg-surface-3 disabled:cursor-default aria-expanded:bg-surface-3"
      trigger={empty ? <span aria-hidden="true" className="size-3.5 rounded-full border border-dashed border-ink-3" /> : mark}
    >
      {(close) => (
        <div className="flex flex-col gap-3">
          {kind === "priority" && (
            <Group label="Urgency">
              {priorityIcons.map((icon, level) => (
                <Choice key={icon} label={level === 0 ? "No bars filled" : `${level} of 4 bars filled`} checked={value.icon === icon} onPick={() => set({ icon })}>
                  <PriorityIcon icon={icon} color={value.color} size={15} />
                </Choice>
              ))}
            </Group>
          )}
          {kind === "type" && (
            <>
              <Group label="Icon">
                {issueTypeIcons.map((icon) => (
                  <Choice key={icon} label={icon.replace("-", " ")} checked={value.icon === icon} onPick={() => set({ icon })}>
                    <TypeIcon icon={icon} color={value.color} size={15} />
                  </Choice>
                ))}
              </Group>
              <Group label="Emoji" action={value.icon ? <Clear onClick={() => set({ icon: null })}>No icon</Clear> : undefined}>
                {emojis.map((emoji) => (
                  <Choice key={emoji} label={emoji} checked={value.icon === emoji} onPick={() => set({ icon: emoji })}>
                    <span className="text-[15px] leading-none">{emoji}</span>
                  </Choice>
                ))}
              </Group>
              <EmojiField value={value.icon && isEmojiIcon(value.icon) && !emojis.includes(value.icon) ? value.icon : ""} onApply={(icon) => set({ icon })} />
            </>
          )}
          <Group
            label="Color"
            action={value.color ? <Clear onClick={() => { set({ color: null }); if (kind === "state" || kind === "tag") close(); }}>{kind === "state" ? "Default" : "No color"}</Clear> : undefined}
          >
            {(kind === "priority" ? priorityColors : optionColors).map((color) => (
              <Choice
                key={color.value}
                label={color.name}
                checked={value.color?.toLowerCase() === color.value}
                onPick={() => {
                  set({ color: color.value });
                  // A dot has one choice to make; icons keep the panel open for the next one.
                  if (kind === "state" || kind === "tag") close();
                }}
              >
                <span className="size-3.5 rounded-full" style={{ background: color.value }} />
              </Choice>
            ))}
          </Group>
          {kind !== "priority" && (
            <HexField
              value={value.color}
              placeholder={kind === "state" && trigger ? statusColor(trigger) : undefined}
              onApply={(color) => set({ color })}
            />
          )}
        </div>
      )}
    </Popover>
  );
}

function Group({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex h-5 items-center justify-between px-0.5">
        <span className="text-xs font-medium text-ink-2">{label}</span>
        {action}
      </div>
      <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-0.5">
        {children}
      </div>
    </div>
  );
}

function Choice({ label, checked, onPick, children }: { label: string; checked: boolean; onPick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="radio" aria-checked={checked} aria-label={label} title={label} className={cell} onClick={onPick}>
      {children}
    </button>
  );
}

function Clear({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="rounded-sm px-1 text-xs text-ink-3 hover:text-ink" onClick={onClick}>
      {children}
    </button>
  );
}

const field = "h-7 min-w-0 flex-1 rounded-md bg-surface px-2 text-sm text-ink outline-none hairline placeholder:text-ink-3 focus:border-line-2";

/** Any color as hex; applies on Enter or when leaving the field. */
function HexField({ value, placeholder, onApply }: { value: string | null; placeholder?: string | undefined; onApply: (color: string) => void }) {
  const [draft, setDraft] = useState(value ?? "");
  const valid = hex.test(draft);
  const apply = () => {
    if (valid && draft.toLowerCase() !== value?.toLowerCase()) onApply(draft.toLowerCase());
  };
  return (
    <label className="flex items-center gap-2 px-0.5 text-xs text-ink-2">
      <span className="shrink-0 font-medium">Custom</span>
      <span aria-hidden="true" className="size-4 shrink-0 rounded-full hairline" style={{ background: valid ? draft : (placeholder ?? "transparent") }} />
      <input
        className={cn(field, "mono", draft && !valid && "text-bad")}
        aria-label="Custom color, hex"
        placeholder="#5b63d3"
        maxLength={7}
        spellCheck={false}
        value={draft}
        onChange={(event) => setDraft(event.target.value.startsWith("#") || !event.target.value ? event.target.value : `#${event.target.value}`)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          }
        }}
      />
    </label>
  );
}

/** Any other emoji, typed or pasted. */
function EmojiField({ value, onApply }: { value: string; onApply: (emoji: string) => void }) {
  const [draft, setDraft] = useState(value);
  const trimmed = draft.trim();
  const valid = isEmojiIcon(trimmed);
  const apply = () => {
    if (valid && trimmed !== value) onApply(trimmed);
  };
  return (
    <label className="flex items-center gap-2 px-0.5 text-xs text-ink-2">
      <span className="shrink-0 font-medium">Other emoji</span>
      <input
        className={cn(field, trimmed && !valid && "text-bad")}
        aria-label="Other emoji"
        placeholder="Type or paste one"
        maxLength={16}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          }
        }}
      />
      {valid && trimmed !== value && <Icon name="check" size={13} className="shrink-0 text-ink-3" />}
    </label>
  );
}
