import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { ReleaseNote } from "@spectron/shared";
import { Button, IconButton } from "../../ui/button";
import { Dialog } from "../../ui/dialog";
import { cn } from "../../ui/cn";

function releaseDate(date: string) {
  return new Date(`${date}T00:00:00`).toLocaleDateString("en", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function NoteMarkdown({ text, resolveImage }: { text: string; resolveImage: (path: string) => string }) {
  const components: Components = {
    a: ({ href, children }) => (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ),
    // Screenshots are small and focused: shown at their own size up to the
    // column width, framed so a light shot does not melt into the dialog.
    img: ({ src, alt }) => (
      <img
        src={typeof src === "string" ? resolveImage(src.replace(/^\.\//, "")) : undefined}
        alt={alt ?? ""}
        loading="lazy"
        className="my-3 block h-auto max-w-full rounded-lg hairline"
      />
    ),
  };
  return (
    <div className="prose-chat text-base text-ink-2 [&_p]:whitespace-normal">
      <Markdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </Markdown>
    </div>
  );
}

function Release({ note, resolveImage }: { note: ReleaseNote; resolveImage: (path: string) => string }) {
  return (
    <article className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <div className="text-xs text-ink-3 tabular-nums">
          {note.version} · {releaseDate(note.date)}
        </div>
        <h3 className="text-lg font-semibold tracking-[-0.01em] text-ink">{note.title}</h3>
        {note.summary && <NoteMarkdown text={note.summary} resolveImage={resolveImage} />}
      </header>
      {note.items.map((item) => (
        <section key={item.title} className="flex flex-col gap-1">
          <h4 className="text-base font-semibold text-ink">{item.title}</h4>
          <NoteMarkdown text={item.body} resolveImage={resolveImage} />
        </section>
      ))}
    </article>
  );
}

/**
 * Release notes, newest first. `mode="new"` is the dialog a page load opens
 * with the releases the user has not seen; `mode="all"` is the full history.
 */
export function ReleaseNotesDialog({
  notes,
  mode,
  resolveImage = (path) => path,
  onClose,
  onShowAll,
}: {
  notes: ReleaseNote[];
  mode: "new" | "all";
  resolveImage?: ((path: string) => string) | undefined;
  onClose: () => void;
  onShowAll?: (() => void) | undefined;
}) {
  return (
    <Dialog title={mode === "new" ? "What’s new" : "Release notes"} onClose={onClose}>
      <div className="flex flex-col gap-8 py-1">
        {notes.length ? (
          notes.map((note) => <Release key={note.version} note={note} resolveImage={resolveImage} />)
        ) : (
          <p className="text-base text-ink-3">No release notes yet.</p>
        )}
      </div>
      {mode === "new" && (
        <div className="sticky bottom-0 -mx-5 -mb-4 mt-6 flex items-center justify-between gap-2 bg-surface px-5 py-3 hairline-t">
          {onShowAll ? (
            <Button variant="ghost" className="-ml-2.5" onClick={onShowAll}>
              All release notes
            </Button>
          ) : (
            <span />
          )}
          {/* Focused on open, so Enter or Escape dismisses it. */}
          <Button variant="primary" autoFocus onClick={onClose}>
            Got it
          </Button>
        </div>
      )}
    </Dialog>
  );
}

/**
 * The bottom of the sidebar: the running version, muted, which opens the
 * release notes; or, once a newer build is deployed, a small notice with a
 * reload button in the same place.
 */
export function VersionSlot({
  version,
  local = false,
  update,
  collapsed = false,
  onOpenNotes,
  onReload,
}: {
  version: string;
  /** A build with no release stamp: shown as "dev". */
  local?: boolean | undefined;
  update?: string | null | undefined;
  collapsed?: boolean | undefined;
  onOpenNotes: () => void;
  onReload: () => void;
}) {
  const label = local ? "dev" : `v${version}`;
  const title = update ? `Spectron ${update} is available. Reload to update.` : "";
  return (
    <>
      {/* Mounted from the start, in both layouts, so screen readers announce
          the text when a new build appears rather than missing a new region. */}
      <span role="status" className="sr-only">
        {title}
      </span>
      <VersionSlotBody
        label={label}
        update={update}
        title={title}
        collapsed={collapsed}
        onOpenNotes={onOpenNotes}
        onReload={onReload}
      />
    </>
  );
}

function VersionSlotBody({
  label,
  update,
  title,
  collapsed,
  onOpenNotes,
  onReload,
}: {
  label: string;
  update: string | null | undefined;
  title: string;
  collapsed: boolean;
  onOpenNotes: () => void;
  onReload: () => void;
}) {
  if (update) {
    if (collapsed)
      return (
        <div className="relative grid place-items-center py-1">
          <IconButton icon="refresh" label={title} onClick={onReload} />
          <span className="pointer-events-none absolute top-1.5 right-3 size-1.5 rounded-full bg-accent" />
        </div>
      );
    return (
      <div className="mb-1 flex items-center gap-2.5 rounded-lg bg-surface px-2.5 py-2 hairline">
        <span className="min-w-0 flex-1 leading-tight">
          <span className="flex items-center gap-1.5 text-compact font-medium text-ink">
            <span className="size-1.5 shrink-0 rounded-full bg-accent" />
            New version
          </span>
          <span className="block truncate pl-3 text-xs text-ink-3 tabular-nums">
            {label} → v{update}
          </span>
        </span>
        <Button variant="secondary" size="sm" onClick={onReload} title={title}>
          Reload
        </Button>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onOpenNotes}
      title="Release notes"
      className={cn(
        "flex h-6 items-center rounded-sm text-xs text-ink-3 tabular-nums hover:text-ink-2",
        collapsed ? "justify-center" : "self-start px-2.5",
      )}
    >
      {label}
    </button>
  );
}
