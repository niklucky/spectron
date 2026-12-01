import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
import { keepOneTabStop, rovingFocus } from "../../ui/roving";

export type OptionStyle = { color: string | null; icon: string | null };

const emojis = ["🐛", "✨", "✅", "📖", "⚡", "🔧", "🧪", "🚩", "📚", "❓", "🚀", "🎨", "🔥", "💡", "📝", "🔒", "📈", "🧹", "🎯", "📦"];
const cell = "inline-grid size-6 place-items-center rounded-md transition-colors outline-none hover:bg-surface-3 focus-visible:ring-2 focus-visible:ring-accent aria-pressed:bg-surface-3 aria-pressed:ring-1 aria-pressed:ring-line-2";
const hex = /^#[0-9a-fA-F]{6}$/;

/**
 * The option's mark as a button: a state's dot, a priority's bars, a type's
 * icon or a tag's color. Opens the choices that suit its kind; each pick
 * calls `onChange` at once with only the fields it changed.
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
  onChange: (patch: Partial<OptionStyle>) => void;
}) {
  const what = kind === "priority" ? "urgency icon" : kind === "type" ? "icon" : "color";
  const named = name.trim() ? `${name.trim()} ` : "";
  const mark = <OptionMark kind={kind} option={{ ...value, trigger }} size={kind === "state" || kind === "tag" ? 16 : 15} />;
  // A state always shows its workflow color; the rest can be blank.
  const empty = kind !== "state" && !value.icon && !value.color;
  const set = (patch: Partial<OptionStyle>) => onChange(patch);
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
            <Group label="Urgency" action={value.icon ? <Clear onClick={() => set({ icon: null })}>No icon</Clear> : undefined}>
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

/** Choices that share one Tab stop; the arrow keys move between them. */
function Group({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => keepOneTabStop(list.current));
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex h-5 items-center justify-between px-0.5">
        <span className="text-xs font-medium text-ink-2">{label}</span>
        {action}
      </div>
      <div ref={list} role="group" aria-label={label} className="flex flex-wrap gap-0.5" onKeyDown={(event) => rovingFocus(event)}>
        {children}
      </div>
    </div>
  );
}

/** Applies at once, so it is a pressed button rather than a radio. */
function Choice({ label, checked, onPick, children }: { label: string; checked: boolean; onPick: () => void; children: ReactNode }) {
  return (
    <button type="button" aria-pressed={checked} aria-label={label} title={label} className={cell} onClick={onPick}>
      {children}
    </button>
  );
}

/**
 * Clears a value. The button disappears once there is nothing to clear, so
 * focus moves to the panel's first choice instead of falling to the page.
 */
function Clear({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="rounded-sm px-1 text-xs text-ink-3 hover:text-ink"
      onClick={(event) => {
        const panel = event.currentTarget.closest<HTMLElement>("[role=dialog]");
        onClick();
        requestAnimationFrame(() => {
          if (panel?.matches(":popover-open") && !panel.contains(document.activeElement))
            panel.querySelector<HTMLElement>("[role=group] button[tabindex='0']")?.focus();
        });
      }}
    >
      {children}
    </button>
  );
}

const fieldClass = "h-7 min-w-0 flex-1 rounded-md bg-surface px-2 text-sm text-ink outline-none hairline placeholder:text-ink-3 focus:border-line-2";

/**
 * Keeps a text field in step with `value` until the user types, so leaving
 * an untouched field never reapplies a value a preset has since replaced.
 */
function useFieldDraft(value: string) {
  const [draft, setDraft] = useState(value);
  const [edited, setEdited] = useState(false);
  // Read in the effect without re-running it when typing starts.
  const typing = useRef(false);
  useEffect(() => {
    // Text the user is still typing survives a new value (say, a rollback).
    if (!typing.current) setDraft(value);
  }, [value]);
  return {
    draft,
    edited,
    /** Read at event time, so a blur right after Escape sees the abandon. */
    typing: () => typing.current,
    edit: (next: string) => {
      typing.current = true;
      setDraft(next);
      setEdited(true);
    },
    /** Applied (pass what was applied) or abandoned: show that value. */
    done: (applied?: string) => {
      typing.current = false;
      setEdited(false);
      setDraft(applied ?? value);
    },
  };
}

/** Any color as hex; applies on Enter or when leaving the field. */
function HexField({ value, placeholder, onApply }: { value: string | null; placeholder?: string | undefined; onApply: (color: string) => void }) {
  const field = useFieldDraft(value ?? "");
  const valid = hex.test(field.draft);
  const apply = () => {
    // Applied even when equal to the shown value: re-entering it is a choice
    // (an edit form sends it over a newer value saved elsewhere).
    if (field.typing() && valid) {
      onApply(field.draft.toLowerCase());
      field.done(field.draft.toLowerCase());
    } else field.done();
  };
  return (
    <label className="flex items-center gap-2 px-0.5 text-xs text-ink-2">
      <span className="shrink-0 font-medium">Custom</span>
      <span aria-hidden="true" className="size-4 shrink-0 rounded-full hairline" style={{ background: valid ? field.draft : (placeholder ?? "transparent") }} />
      <input
        className={cn(fieldClass, "mono", field.draft && !valid && "text-bad")}
        aria-label="Custom color, hex"
        placeholder="#5b63d3"
        maxLength={7}
        spellCheck={false}
        value={field.draft}
        onChange={(event) => field.edit(event.target.value.startsWith("#") || !event.target.value ? event.target.value : `#${event.target.value}`)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          }
          // Escape closes the picker without saving what was typed.
          if (event.key === "Escape") field.done();
        }}
      />
    </label>
  );
}

/** Any other emoji, typed or pasted. */
function EmojiField({ value, onApply }: { value: string; onApply: (emoji: string) => void }) {
  const field = useFieldDraft(value);
  const trimmed = field.draft.trim();
  const valid = isEmojiIcon(trimmed);
  const apply = () => {
    if (field.typing() && valid) {
      onApply(trimmed);
      // A preset shows in the grid, not here, so the field goes back to empty.
      field.done(emojis.includes(trimmed) ? "" : trimmed);
    } else field.done();
  };
  return (
    <label className="flex items-center gap-2 px-0.5 text-xs text-ink-2">
      <span className="shrink-0 font-medium">Other emoji</span>
      <input
        className={cn(fieldClass, trimmed && !valid && "text-bad")}
        aria-label="Other emoji"
        placeholder="Type or paste one"
        maxLength={16}
        value={field.draft}
        onChange={(event) => field.edit(event.target.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          }
          // Escape closes the picker without saving what was typed.
          if (event.key === "Escape") field.done();
        }}
      />
      {field.edited && valid && trimmed !== value && <Icon name="check" size={13} className="shrink-0 text-ink-3" />}
    </label>
  );
}
