import { useEffect, useMemo, useRef, useState } from "react";
import { createId, ISSUE_DESCRIPTION_MAX_LENGTH, projectFileURL, textFileFormat } from "@spectron/shared";
import { officeFileFormat } from "../../../lib/office-file-format";
import { attachmentLink, insertAttachmentLinks } from "./attachment-input";
import type { IssueFileActions } from "./issue-files";

/** Files kept in an issue draft until it is saved. */
export type DraftFiles = ReturnType<typeof useDraftFiles>;

const draftLink = /\[((?:\\[^\n]|[^\\\[\]\n])*)\]\((#spectron-attachment-[\w-]{21})\)/g;
const draftLabel = (label: string) => label.replace(/\\(.)/g, "$1");
export const draftAttachmentLabels = (text: string) => text.replace(draftLink, (_, label: string) => draftLabel(label));

export function useDraftFiles(actions: Pick<IssueFileActions, "upload" | "limits">, initialFiles: File[] = []) {
  const [files, setFiles] = useState<File[]>(initialFiles);
  const references = useRef(new Map<File, string>());
  // Reuse a completed upload if saving the issue has to be retried.
  const uploaded = useRef(new Map<File, { projectId: string; id: string }>());
  const previews = useMemo(() => {
    const map = new Map<File, string>();
    for (const file of files)
      if (file.type.startsWith("image/") || file.type.startsWith("video/") || textFileFormat(file.name, file.type) || officeFileFormat(file.name, file.type)) map.set(file, URL.createObjectURL(file));
    return map;
  }, [files]);
  useEffect(() => () => { for (const url of previews.values()) URL.revokeObjectURL(url); }, [previews]);
  return {
    files,
    previews,
    add(incoming: File[]) {
      setFiles((previous) => {
        const next = [...previous];
        for (const file of incoming)
          if (!next.some((f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified)) next.push(file);
        return next;
      });
    },
    addInline(incoming: File[], editor: HTMLTextAreaElement) {
      const links = incoming.map(() => `#spectron-attachment-${createId()}`);
      const insertion = insertAttachmentLinks(editor.value, editor.selectionStart, editor.selectionEnd,
        incoming.map((file, index) => attachmentLink(file.name, links[index]!)));
      if (insertion.text.length > editor.maxLength) throw new Error("The text is too long to add an attachment link.");
      for (const [index, file] of incoming.entries()) references.current.set(file, links[index]!);
      setFiles((previous) => [...previous, ...incoming]);
      return insertion;
    },
    fileForReference(href: string) {
      return files.find((file) => references.current.get(file) === href);
    },
    remove(file: File, text: string) {
      const reference = references.current.get(file);
      references.current.delete(file);
      uploaded.current.delete(file);
      setFiles((previous) => previous.filter((f) => f !== file));
      return reference ? text.replace(draftLink, (link, _label: string, href: string) => href === reference ? "" : link) : text;
    },
    reset() {
      setFiles([]);
      references.current.clear();
      uploaded.current.clear();
    },
    /** Uploads the draft files and resolves references for the chosen project. Keep the draft intact on failure. */
    async prepare(projectId: string, text: string, onProgress: (text: string) => void) {
      if (files.length > 20) throw new Error("Attach up to 20 files per issue.");
      if (files.length) {
        const { maxBytes } = await actions.limits();
        const invalid = files.find((file) => !file.size || file.size > maxBytes);
        if (invalid) throw new Error(`${invalid.name}: choose a non-empty file up to ${Math.round(maxBytes / 1024 / 1024)} MB.`);
      }
      const projectFileIds: string[] = [];
      const urls = new Map<string, string>();
      for (const [index, file] of files.entries()) {
        onProgress(`Uploading ${index + 1} of ${files.length}…`);
        let saved = uploaded.current.get(file);
        if (!saved || saved.projectId !== projectId) {
          const row = await actions.upload(projectId, file);
          saved = { projectId, id: row.projectFileId };
          uploaded.current.set(file, saved);
        }
        projectFileIds.push(saved.id);
        const reference = references.current.get(file);
        if (reference) urls.set(reference, projectFileURL(projectId, saved.id));
      }
      const description = text.replace(draftLink, (_, label: string, href: string) => {
        const url = urls.get(href);
        return url ? `[${label}](${url})` : draftLabel(label);
      });
      if (description.length > ISSUE_DESCRIPTION_MAX_LENGTH) throw new Error("The description is too long with the attachment links. Shorten it and try again.");
      return { description, projectFileIds };
    },
  };
}
