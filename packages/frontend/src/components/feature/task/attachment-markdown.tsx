import { useRef, type ReactNode } from "react";
import { filePreviewKind, isProjectFileURL, projectFileURL, type ProjectFileSummary } from "@spectron/shared";
import { MessageMarkdown, type MarkdownMention } from "../../ui/message-markdown";
import { Icon } from "../../ui/icon";
import { useAttachmentGallery } from "./attachment-gallery";
import type { DraftFiles } from "./draft-files";

const chipClass = "inline-flex max-w-full items-baseline gap-1 rounded-md bg-surface-3 px-1.5 text-sm text-ink";

function AttachmentChip({ label, preview, href, open }: {
  label: ReactNode;
  preview?: string | undefined;
  href?: string | undefined;
  open?: (() => void) | undefined;
}) {
  const chip = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLSpanElement>(null);
  const show = () => {
    const element = popup.current, anchor = chip.current?.getBoundingClientRect();
    if (!element || !anchor || !element.showPopover) return;
    element.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - 296))}px`;
    element.style.top = `${Math.min(anchor.bottom + 5, window.innerHeight - 8)}px`;
    element.style.transform = "";
    element.showPopover();
    if (element.getBoundingClientRect().bottom > window.innerHeight - 8) {
      element.style.top = `${anchor.top - 5}px`;
      element.style.transform = "translateY(-100%)";
    }
  };
  const hide = () => popup.current?.hidePopover?.();
  const content = <><Icon name={preview ? "image" : "file"} size={12} className="shrink-0 self-center" />{label}</>;
  return (
    <span ref={chip} onPointerEnter={show} onPointerLeave={hide} onFocus={show} onBlur={hide}>
      {href ? (
        <a
          className={chipClass}
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => {
            if (!open || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            hide();
            open();
          }}
        >{content}</a>
      ) : <span className={chipClass} tabIndex={preview ? 0 : undefined}>{content}</span>}
      {preview && (
        <span ref={popup} popover="manual" data-attachment-preview aria-hidden="true"
          className="pointer-events-none fixed inset-auto m-0 w-72 max-w-[calc(100vw-16px)] overflow-hidden rounded-lg border-0 bg-surface p-1 shadow-pop hairline">
          <img src={preview} alt="" loading="lazy" className="h-40 w-full rounded-md object-contain" />
        </span>
      )}
    </span>
  );
}

export function AttachmentMarkdown({
  text,
  files,
  mentions,
  draft,
}: {
  text: string;
  files: ProjectFileSummary[];
  mentions?: MarkdownMention[];
  draft?: DraftFiles | undefined;
}) {
  const openGallery = useAttachmentGallery();
  return (
    <MessageMarkdown
      text={text}
      mentions={mentions ?? []}
      renderLink={(href, label) => {
        if (href.startsWith("#spectron-attachment-") && draft) {
          const file = draft.fileForReference(href);
          return file
            ? <AttachmentChip label={label} preview={filePreviewKind(file.type) === "image" ? draft.previews.get(file) : undefined} />
            : <span className={chipClass}>{label} · File removed</span>;
        }
        if (!isProjectFileURL(href)) return;
        const file = files.find((item) => projectFileURL(item.projectId, item.projectFileId) === href);
        if (!file) return <span className={chipClass}>{label} · File unavailable</span>;
        return (
          <AttachmentChip
            label={label}
            href={openGallery ? href : projectFileURL(file.projectId, file.projectFileId, filePreviewKind(file.contentType) === null)}
            preview={filePreviewKind(file.contentType) === "image" ? href : undefined}
            open={openGallery ? () => openGallery(file) : undefined}
          />
        );
      }}
      renderImage={(image) => {
        const file = files.find((file) => file.inlineExternalId === image.id && filePreviewKind(file.contentType) === "image");
        if (!file)
          return (
            <span className="inline-flex items-center gap-1.5 rounded-md bg-surface-3 px-2 py-1 text-sm text-ink-3" title={`${image.filename || "Image"} is not available in this workspace`}>
              <Icon name="image" size={13} />
              {image.filename || "Image"} unavailable
            </span>
          );
        const url = projectFileURL(file.projectId, file.projectFileId);
        return (
          <a href={url} title={file.filename} target="_blank" rel="noreferrer"
            onClick={(event) => { if (openGallery && !event.metaKey && !event.ctrlKey) { event.preventDefault(); openGallery(file); } }}>
            <img src={url} alt={image.filename || file.filename} loading="lazy" style={{ maxWidth: "100%", height: "auto", width: image.width || undefined, verticalAlign: "middle" }} />
          </a>
        );
      }}
    />
  );
}
