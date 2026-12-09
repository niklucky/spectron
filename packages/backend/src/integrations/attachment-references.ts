/** Exact ADF references only: ambiguous filenames must remain standalone. */
export function referencedAttachmentIds(
  document: unknown,
  files: { id: string; externalId: string | null; filename: string }[],
): string[] {
  const result = new Set<string>();
  function visit(value: unknown) {
    if (!value || typeof value !== "object") return;
    const node = value as { type?: string; attrs?: Record<string, unknown>; content?: unknown[] };
    if ((node.type === "media" || node.type === "mediaInline") && node.attrs) {
      const matches = files.filter((f) => f.externalId === node.attrs!.id || f.filename === node.attrs!.alt);
      if (matches.length === 1) result.add(matches[0]!.id);
    }
    node.content?.forEach(visit);
  }
  visit(document);
  return [...result];
}
import { isProjectFileURL } from "@spectron/shared";
import { fromMarkdown } from "mdast-util-from-markdown";

type MarkdownNode = {
  type: string;
  url?: string | undefined;
  value?: string | undefined;
  alt?: string | null | undefined;
  children?: MarkdownNode[] | undefined;
  position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } } | undefined;
};

function labelOf(node: MarkdownNode): string {
  return node.value ?? node.alt ?? node.children?.map(labelOf).join("") ?? "";
}

function projectFileLinks(text: string) {
  const links: { url: string; label: string; start: number; end: number }[] = [];
  function visit(node: MarkdownNode) {
    if (node.type === "link" && node.url && isProjectFileURL(node.url)) {
      const start = node.position?.start.offset, end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) links.push({ url: node.url, label: labelOf(node), start, end });
    } else node.children?.forEach(visit);
  }
  if (text.includes("/api/files/")) visit(fromMarkdown(text));
  return links;
}

export function projectFileReferences(text: string): Set<string> {
  return new Set(projectFileLinks(text).map((link) => link.url));
}

/** Project file URLs require a Spectron session, so exports send the file label. */
export function projectFileLinkLabels(text: string): string {
  let result = "", offset = 0;
  for (const { start, end, label } of projectFileLinks(text)) {
    result += text.slice(offset, start) + label;
    offset = end;
  }
  return result + text.slice(offset);
}

/** Whether imported text is the exported version of text with Spectron attachments. */
export function matchesProjectFileLabels(local: string, imported: string, normalize = (text: string) => text) {
  const labels = projectFileLinkLabels(local);
  return labels !== local && normalize(labels) === imported;
}
