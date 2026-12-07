import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Icon } from "../../ui/icon";
import { Avatar } from "../../ui/avatar";
import { cn } from "../../ui/cn";
import type { Palette, Theme } from "../../../hooks/use-theme";

type AccountAction = "profile" | "language" | "signout" | "ai";
export function AccountMenu({
  name,
  email,
  image,
  theme,
  palette,
  collapsed = false,
  tab = false,
  onThemeChange: setTheme,
  onPaletteChange: setPalette,
  onAction,
}: {
  name: string;
  email?: string | undefined;
  image?: string | null | undefined;
  theme: Theme;
  palette?: Palette | undefined;
  collapsed?: boolean | undefined;
  /** In the phone's bottom bar: the avatar over a short label, the menu above it. */
  tab?: boolean | undefined;
  onThemeChange: (theme: Theme) => void;
  onPaletteChange?: ((palette: Palette) => void) | undefined;
  onAction: (action: AccountAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const toggle = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    // Fixed placement above the trigger: the sidebar column clips overflow,
    // which would hide the menu when the sidebar is collapsed.
    if (rect)
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 256 - 8)),
        bottom: window.innerHeight - rect.top + 8,
        // Never taller than the room above the trigger: a short window scrolls the menu instead.
        maxHeight: Math.max(120, rect.top - 16),
      });
    setOpen((value) => !value);
  };
  const act = (action: AccountAction) => {
    setOpen(false);
    onAction(action);
  };
  useEffect(() => {
    const close = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    // Placed and capped for the window as it was: a resized window closes the menu, and reopening measures again.
    const resized = () => setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("resize", resized);
    };
  }, []);
  const item =
    "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-base text-ink hover:bg-surface-2 max-[700px]:min-h-11";
  return (
    <div className={cn("relative", tab ? "flex flex-1" : "mt-1")} ref={ref}>
      {open && (
        <div
          className="fixed z-30 w-64 overflow-y-auto rounded-xl bg-surface p-1.5 shadow-pop hairline"
          style={position}
          aria-label="Account options"
          role="menu"
        >
          <div className="px-2.5 pt-1.5 pb-2">
            <div className="truncate text-base font-semibold">{name}</div>
            {email && <div className="truncate text-sm text-ink-3">{email}</div>}
          </div>
          <div className="label-caps px-2.5 pt-1 pb-1">Appearance</div>
          <div className="flex gap-1 px-1.5 pb-1.5">
            {(["light", "dark", "system"] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="menuitemradio"
                aria-checked={theme === value}
                onClick={() => setTheme(value)}
                className={cn(
                  "flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-sm capitalize",
                  theme === value
                    ? "bg-surface-3 font-medium text-ink"
                    : "text-ink-2 hover:bg-surface-2",
                )}
              >
                <Icon
                  name={value === "dark" ? "moon" : value === "light" ? "sun" : "globe"}
                  size={13}
                />
                {value}
              </button>
            ))}
          </div>
          {setPalette && palette && (
            <div className="flex gap-1 px-1.5 pb-1.5">
              {(["warm", "slate"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="menuitemradio"
                  aria-checked={palette === value}
                  onClick={() => setPalette(value)}
                  className={cn(
                    "flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md text-sm capitalize",
                    palette === value
                      ? "bg-surface-3 font-medium text-ink"
                      : "text-ink-2 hover:bg-surface-2",
                  )}
                >
                  <span
                    className="size-2.5 rounded-full"
                    style={{ background: value === "warm" ? "#0f766e" : "#3b5ba9" }}
                  />
                  {value}
                </button>
              ))}
            </div>
          )}
          <div className="my-1 h-px bg-line-soft" />
          <button type="button" role="menuitem" className={item} onClick={() => act("profile")}>
            <Icon name="user" size={15} className="text-ink-2" />
            Profile
          </button>
          <button type="button" role="menuitem" className={item} onClick={() => act("ai")}>
            <Icon name="sparkle" size={15} className="text-ink-2" />
            AI connections & agents
          </button>
          <button type="button" role="menuitem" className={item} onClick={() => act("language")}>
            <Icon name="globe" size={15} className="text-ink-2" />
            <span className="flex-1">Language</span>
            <span className="text-xs text-ink-3">English</span>
          </button>
          <div className="my-1 h-px bg-line-soft" />
          <button type="button" role="menuitem" className={item} onClick={() => act("signout")}>
            <Icon name="logout" size={15} className="text-ink-2" />
            Sign out
          </button>
        </div>
      )}
      <button
        type="button"
        ref={triggerRef}
        className={cn(
          tab
            ? "flex flex-1 flex-col items-center justify-center gap-[3px] text-2xs font-medium"
            : "flex h-12 w-full items-center gap-2.5 rounded-lg px-1.5 text-left hover:bg-surface-3",
          tab ? (open ? "text-ink" : "text-ink-3") : open && "bg-surface-3",
        )}
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Open account menu"
        title={name}
      >
        <Avatar name={name} image={image} size={tab ? "sm" : "md"} />
        {tab && "You"}
        {!collapsed && !tab && (
          <span className="min-w-0 flex-1 leading-tight">
            <span className="block truncate text-base font-semibold">{name}</span>
            {email && <span className="block truncate text-xs text-ink-3">{email}</span>}
          </span>
        )}
        {!collapsed && !tab && <Icon name="chevron" size={14} className="text-ink-3" />}
      </button>
    </div>
  );
}
