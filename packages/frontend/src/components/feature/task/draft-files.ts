import { useEffect, useMemo, useRef, useState } from "react";
import { textFileFormat } from "@spectron/shared";
import { officeFileFormat } from "../../../lib/office-file-format";
import type { IssueFileActions } from "./issue-files";

/** Files picked for an issue that does not exist yet. They are uploaded to the project when the issue is created. */
export type DraftFiles = ReturnType<typeof useDraftFiles>;

export function useDraftFiles(actions: Pick<IssueFileActions, "upload" | "limits">) {
  const [files, setFiles] = useState<File[]>([]);
  // A retry after a failed create does not upload the same file twice.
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
    remove(file: File) {
      setFiles((previous) => previous.filter((f) => f !== file));
    },
    /** Uploads the files to `projectId` and returns their project file ids, reporting progress as text. */
    async upload(projectId: string, onProgress: (text: string) => void): Promise<string[]> {
      if (files.length > 20) throw new Error("Attach up to 20 files per issue.");
      const ids: string[] = [];
      if (!files.length) return ids;
      const { maxBytes } = await actions.limits();
      const tooLarge = files.find((file) => file.size > maxBytes);
      if (tooLarge) throw new Error(`${tooLarge.name} exceeds the ${Math.round(maxBytes / 1024 / 1024)} MB file limit.`);
      for (const [index, file] of files.entries()) {
        onProgress(`Uploading ${index + 1} of ${files.length}…`);
        let saved = uploaded.current.get(file);
        if (!saved || saved.projectId !== projectId) {
          const row = await actions.upload(projectId, file);
          saved = { projectId, id: row.projectFileId };
          uploaded.current.set(file, saved);
        }
        ids.push(saved.id);
      }
      return ids;
    },
  };
}
