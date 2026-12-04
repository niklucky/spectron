import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { filePreviewKind, projectFileURL, type ProjectFileSummary } from "@spectron/shared";
import { IconButton } from "../../ui/button";
import { Icon } from "../../ui/icon";
import type { IssueFileActions } from "./issue-files";

/** Zoom range and step, in percent of the fitted size. */
const zoomMin = 10, zoomMax = 300, zoomStep = 10;

const GalleryContext = createContext<((file: ProjectFileSummary) => void) | null>(null);
export const useAttachmentGallery = () => useContext(GalleryContext);

/** Full-screen viewer for issue attachments with keyboard navigation and zoom. */
export function AttachmentGallery({ children, projectId, issueId, actions }: {
  children: ReactNode; projectId: string; issueId: string; actions: IssueFileActions;
}) {
  const [files, setFiles] = useState<ProjectFileSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  // Percent of the fitted size: 100 fits the image to the screen.
  const [zoom, setZoom] = useState(100);
  const [error, setError] = useState("");
  // The loaded image's own size (0 for an SVG without one) and the room it has; together they give the fitted (100%) size.
  const [natural, setNatural] = useState<{ id: string; width: number; height: number } | null>(null);
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null);
  const request = useRef(0);
  const viewport = useRef<HTMLDivElement>(null);
  const index = files.findIndex(f => f.projectFileId === selected);
  const file = files[index];
  const close = () => { request.current++; setSelected(null); };
  useEffect(() => { close(); return () => { request.current++; }; }, [projectId, issueId]);
  useEffect(() => { setZoom(100); viewport.current?.scrollTo(0, 0); setError(""); }, [selected]);
  function navigate(direction: number) {
    if (files.length > 1) setSelected(files[(index + direction + files.length) % files.length]!.projectFileId);
  }
  useEffect(() => {
    if (!selected) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLMediaElement) return;
      if (event.key === "Escape") close();
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        navigate(event.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [selected, files]);
  const open = (clicked: ProjectFileSummary) => {
    const version = ++request.current;
    setFiles([clicked]); setSelected(clicked.projectFileId); setError("");
    void actions.list(projectId, issueId).then(rows => {
      if (version !== request.current) return;
      setFiles(rows.some(f => f.projectFileId === clicked.projectFileId) ? rows : [clicked, ...rows]);
    }).catch(() => { if (version === request.current) setError("Could not load the other attachments. Close and reopen to retry."); });
  };
  const kind = file ? filePreviewKind(file.contentType) : null;
  const shown = !!file;
  useEffect(() => {
    const element = viewport.current;
    // Measured on the frame around the scroller: its scrollbars, shown once zoomed in, must not change the fit.
    const frame = element?.parentElement;
    if (!shown || !element || !frame) return;
    const measure = () => {
      const style = getComputedStyle(element);
      setRoom({
        width: frame.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        height: frame.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [shown]);
  // Only the size of the image on screen counts; a new one is sized by CSS until it loads.
  const loaded = natural && natural.id === file?.projectFileId ? natural : null;
  // An SVG without its own size takes the whole room as its 100%.
  const base = loaded && (loaded.width > 0 && loaded.height > 0 ? loaded : room);
  // 100% is the image fitted into the room, never enlarged; other levels scale that size.
  const fit = base && room ? Math.min(1, room.width / base.width, room.height / base.height) : null;
  const imageWidth = base && fit ? Math.max(1, Math.floor(base.width * fit * zoom / 100)) : null;
  const tool = "grid size-8 place-items-center rounded-md text-white/80 hover:bg-white/10 hover:text-white disabled:opacity-30";
  return <GalleryContext.Provider value={open}>
    {children}
    {file && (
      <div role="dialog" aria-modal="true" aria-label={file.filename} className="fixed inset-0 z-50 flex flex-col bg-black/90 text-white backdrop-blur-sm" onClick={(event) => {
        const { target, currentTarget } = event;
        if (target === currentTarget || (kind === "image" && target instanceof Element && !target.closest("img, button, a"))) {
          close();
        }
      }}>
        <div className="flex h-14 items-center gap-1 px-3">
          <span className="min-w-0 flex-1 truncate px-2 text-sm font-medium">{file.filename}</span>
          {kind === "image" && <>
            <button type="button" className={tool} aria-label="Zoom out" disabled={zoom <= zoomMin} onClick={() => setZoom(z => Math.max(zoomMin, z - zoomStep))}>−</button>
            <button type="button" className="mono h-8 rounded-md px-2 text-xs text-white/80 hover:bg-white/10" onClick={() => setZoom(100)} aria-label="Fit image">{zoom}%</button>
            <button type="button" className={tool} aria-label="Zoom in" disabled={zoom >= zoomMax} onClick={() => setZoom(z => Math.min(zoomMax, z + zoomStep))}>+</button>
          </>}
          <a href={projectFileURL(file.projectId, file.projectFileId, true)} className={tool} aria-label="Download" title="Download"><Icon name="download" size={16} /></a>
          <button type="button" className={tool} aria-label="Close" onClick={close}><Icon name="close" size={16} /></button>
        </div>
        <div className="relative flex min-h-0 flex-1 items-center justify-center">
          {files.length > 1 && (
            <>
              <button type="button" aria-label="Previous attachment" className="absolute top-1/2 left-3 z-10 grid size-10 -translate-y-1/2 place-items-center rounded-full bg-white/10 hover:bg-white/20" onClick={() => navigate(-1)}><Icon name="back" size={18} /></button>
              <button type="button" aria-label="Next attachment" className="absolute top-1/2 right-3 z-10 grid size-10 -translate-y-1/2 place-items-center rounded-full bg-white/10 hover:bg-white/20" onClick={() => navigate(1)}><Icon name="chevron-right" size={18} /></button>
            </>
          )}
          <div className="size-full overflow-auto p-4" ref={viewport} tabIndex={0} aria-label="Attachment preview">
            {kind === "image" ? (
              <div className="grid min-h-full w-max min-w-full place-items-center">
                <img key={file.projectFileId} src={projectFileURL(file.projectId, file.projectFileId)} alt={file.filename} onLoad={(event) => {
                  const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
                  setNatural({ id: file.projectFileId, width, height });
                }} onError={() => setError("Could not load this image.")} className="max-h-full max-w-full rounded-md object-contain" style={{ cursor: zoom > 100 ? "zoom-out" : "zoom-in", ...(imageWidth ? { width: imageWidth, height: "auto", maxWidth: "none", maxHeight: "none" } : {}) }} onClick={() => setZoom(z => z === 100 ? 200 : 100)} />
              </div>
            ) : kind === "video" ? (
              <div className="grid size-full place-items-center"><video key={file.projectFileId} controls autoPlay src={projectFileURL(file.projectId, file.projectFileId)} className="max-h-full max-w-full rounded-md" /></div>
            ) : kind === "audio" ? (
              <div className="grid size-full place-items-center"><audio key={file.projectFileId} controls autoPlay src={projectFileURL(file.projectId, file.projectFileId)} /></div>
            ) : (
              <div className="grid size-full place-items-center">
                <div className="flex flex-col items-center gap-3 rounded-xl bg-white/5 px-10 py-8 text-center">
                  <Icon name="file" size={40} className="text-white/70" />
                  <p className="text-sm">{file.filename}</p>
                  <a href={projectFileURL(file.projectId, file.projectFileId, true)} className="inline-flex h-8 items-center gap-1.5 rounded-md bg-white px-3 text-sm font-medium text-black"><Icon name="download" size={14} />Download file</a>
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="flex h-10 items-center justify-center gap-2 text-xs text-white/60">
          <span aria-live="polite">{index + 1} / {files.length}</span>
          {error && <span role="alert" className="text-bad">{error}</span>}
        </div>
      </div>
    )}
  </GalleryContext.Provider>;
}
