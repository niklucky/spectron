import { projectFileURL, trackerImages } from "@spectron/shared";
import { projectFileReferences, referencedAttachmentIds } from "./integrations/attachment-references";
import { saveHistorySourceDate } from "./history-changes";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileTypeFromFile } from "file-type";
import { and, asc, desc, eq, ilike, inArray, isNull, sql } from "drizzle-orm";
import { schema, type Database } from "@spectron/db";
import {
  createId,
  defaultMaxFileBytes,
  hasBinaryTextControls,
  textFileFormat,
  type FilePage,
  type ProjectFileSummary,
  type StoredFile,
} from "@spectron/shared";
import { ProjectAccessError } from "./projects";

const {
  storedFile: file,
  projectFile,
  issueAttachment,
  project,
  projectMember,
  issue,
  issueHistory,
  projectHistory,
} = schema;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type FileStorageConfig = {
  root: string;
  maxBytes?: number;
  delivery?: "stream" | "nginx";
};
export class FileInputError extends Error {}
export class FileSizeError extends FileInputError {}
export class FileUnavailableError extends Error {}
const fileSummary = (row: typeof file.$inferSelect): StoredFile => ({
  id: row.id,
  filename: row.filename,
  contentType: row.contentType,
  sizeBytes: row.sizeBytes,
  uploadedBy: row.uploadedBy ?? row.externalUploaderId!,
  createdAt: row.createdAt.toISOString(),
});
async function member(
  tx: Tx,
  userId: string,
  projectId: string,
  write = false,
) {
  const [p] = await tx
    .select()
    .from(project)
    .where(eq(project.id, projectId))
    .for(write ? "update" : "share");
  const [m] = await tx
    .select()
    .from(projectMember)
    .where(
      and(
        eq(projectMember.projectId, projectId),
        eq(projectMember.userId, userId),
      ),
    )
    .for("share");
  if (!p || !m) throw new ProjectAccessError("Project not found.");
  if (write && p.state !== "active")
    throw new FileInputError("Archived projects are read-only.");
  return p;
}
async function editableIssue(tx: Tx, projectId: string, issueId: string) {
  const [row] = await tx
    .select()
    .from(issue)
    .where(and(eq(issue.id, issueId), eq(issue.projectId, projectId)));
  if (!row) throw new ProjectAccessError("Issue not found.");
  if (row.deletedAt)
    throw new FileInputError(
      "Restore the issue before changing its attachments.",
    );
  return row;
}
const visibleFile = and(
  eq(file.status, "ready"),
  isNull(file.deletedAt),
  isNull(projectFile.deletedAt),
);
async function detectTextFile(path: string, filename: string) {
  const format = textFileFormat(filename);
  if (!format) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for await (const chunk of createReadStream(path)) {
      if (hasBinaryTextControls(decoder.decode(chunk, { stream: true }))) return;
    }
    decoder.decode();
  } catch (error) {
    if (error instanceof TypeError) return; // Invalid UTF-8.
    throw error;
  }
  return { mime: format.mime, ext: format.extension.toLowerCase() };
}

type AttachInput = {
  projectId: string;
  issueId: string;
  sourceProjectId: string;
  projectFileId: string;
};
type ImportedFile = { externalId: string; createdAt?: Date | undefined };
/** Attaches a project file to an issue inside the caller's transaction and records history. */
const attachedFile = (
  row: typeof file.$inferSelect,
  association: typeof projectFile.$inferSelect,
) => ({ ...fileSummary(row), projectFileId: association.id, projectId: association.projectId });
export async function attachInTx(tx: Tx, userId: string, input: AttachInput, imported?: ImportedFile) {
  await editableIssue(tx, input.projectId, input.issueId);
  const [source] = await tx
    .select({ file, association: projectFile })
    .from(projectFile)
    .innerJoin(file, eq(file.id, projectFile.fileId))
    .where(
      and(
        eq(projectFile.id, input.projectFileId),
        eq(projectFile.projectId, input.sourceProjectId),
        visibleFile,
      ),
    );
  if (!source) throw new ProjectAccessError("File not found.");
  if (imported?.createdAt && source.file.createdAt.getTime() !== imported.createdAt.getTime()) {
    await tx.update(file).set({ createdAt: imported.createdAt, updatedAt: sql`${file.updatedAt}` })
      .where(eq(file.id, source.file.id));
    source.file.createdAt = imported.createdAt;
  }
  let [target] = await tx
    .select()
    .from(projectFile)
    .where(
      and(
        eq(projectFile.projectId, input.projectId),
        eq(projectFile.fileId, source.file.id),
      ),
    );
  if (!target || target.deletedAt) {
    const before = target?.deletedAt?.toISOString() ?? null;
    [target] = await tx
      .insert(projectFile)
      .values({ projectId: input.projectId, fileId: source.file.id })
      .onConflictDoUpdate({
        target: [projectFile.projectId, projectFile.fileId],
        set: { deletedAt: null },
      })
      .returning();
    await tx.insert(projectHistory).values({
      projectId: input.projectId,
      actorUserId: userId,
      entityType: "project_file",
      entityId: target!.id,
      changes: {
        file: {
          before: before ? { deletedAt: before } : null,
          after: {
            fileId: source.file.id,
            filename: source.file.filename,
          },
        },
      },
    });
  }
  const [existing] = await tx
    .select()
    .from(issueAttachment)
    .where(
      and(
        eq(issueAttachment.issueId, input.issueId),
        eq(issueAttachment.projectFileId, target!.id),
      ),
    );
  if (existing && imported) {
    const createdAt = imported.createdAt ?? existing.createdAt;
    if (existing.externalId !== imported.externalId || existing.createdAt.getTime() !== createdAt.getTime()) {
      await tx.update(issueAttachment).set({ externalId: imported.externalId, createdAt, updatedAt: sql`${issueAttachment.updatedAt}` })
        .where(eq(issueAttachment.id, existing.id));
      if (imported.createdAt) {
        const [creation] = await tx.select({ id: issueHistory.id }).from(issueHistory).where(and(
          eq(issueHistory.issueId, input.issueId), eq(issueHistory.entityType, "attachment"),
          eq(issueHistory.entityId, existing.id), eq(issueHistory.action, "created"),
        )).limit(1);
        if (creation) await saveHistorySourceDate(tx, creation.id, createdAt);
      }
    }
  }
  if (existing && (imported || !existing.deletedAt)) return { id: existing.id, file: attachedFile(source.file, target!) };
  const [last] = await tx
    .select({ position: issueAttachment.position })
    .from(issueAttachment)
    .where(eq(issueAttachment.issueId, input.issueId))
    .orderBy(desc(issueAttachment.position))
    .limit(1);
  const [attachment] = await tx
    .insert(issueAttachment)
    .values({
      projectId: input.projectId,
      issueId: input.issueId,
      projectFileId: target!.id,
      position: (last?.position ?? -1) + 1,
      externalId: imported?.externalId,
      createdAt: imported?.createdAt,
    })
    .onConflictDoUpdate({
      target: [issueAttachment.issueId, issueAttachment.projectFileId],
      set: { deletedAt: null },
    })
    .returning();
  await tx.insert(issueHistory).values({
    issueId: input.issueId,
    entityType: "attachment",
    entityId: attachment!.id,
    actorUserId: userId,
    action: existing ? "restored" : "created",
    createdAt: existing ? undefined : imported?.createdAt,
    changes: {
      attachment: {
        before: null,
        after: {
          filename: source.file.filename,
          fileId: source.file.id,
          projectFileId: target!.id,
        },
      },
    },
  });
  return { id: attachment!.id, file: attachedFile(source.file, target!) };
}
export function createFileService(db: Database, config?: FileStorageConfig) {
  const maxBytes = config?.maxBytes ?? defaultMaxFileBytes;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("Invalid file size limit.");
  function pathFor(key: string) {
    if (!config?.root)
      throw new FileUnavailableError("File storage is not configured.");
    if (
      !/^(?:\.pending\/[A-Za-z0-9_-]{21}|\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]{21}\.[a-z0-9]+)$/.test(
        key,
      )
    )
      throw new FileUnavailableError("File unavailable.");
    return resolve(config.root, key);
  }
  return {
    maxBytes,
    delivery: config?.delivery ?? "stream",
    async upload(
      userId: string,
      projectId: string,
      originalName: string,
      body: ReadableStream<Uint8Array>,
      declaredSize?: number,
      options?: { attachToIssueId?: string | undefined; imported?: ImportedFile },
    ) {
      const filename = Buffer.from(originalName, "utf8")
        .toString("utf8")
        .split(/[\\/]/)
        .at(-1)!
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trim();
      if (!filename || filename.length > 255)
        throw new FileInputError("Choose a filename of up to 255 characters.");
      if (
        declaredSize !== undefined &&
        (!Number.isSafeInteger(declaredSize) ||
          declaredSize < 1 ||
          declaredSize > maxBytes)
      )
        throw new FileSizeError(
          `Files must contain between 1 and ${maxBytes} bytes.`,
        );
      const id = createId();
      const pendingKey = `.pending/${id}`;
      const pendingPath = pathFor(pendingKey);
      const attachTo = options?.attachToIssueId;
      await db.transaction(async (tx) => {
        await member(tx, userId, projectId, true);
        // Fail before streaming any bytes when the issue cannot take attachments.
        if (attachTo) await editableIssue(tx, projectId, attachTo);
        await tx
          .insert(file)
          .values({ id, uploadedBy: userId, filename, storageKey: pendingKey });
      });
      let sizeBytes = 0;
      try {
        await mkdir(dirname(pendingPath), { recursive: true });
        const counter = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            sizeBytes += chunk.length;
            if (sizeBytes > maxBytes)
              done(
                new FileSizeError(`File exceeds the ${maxBytes}-byte limit.`),
              );
            else done(null, chunk);
          },
        });
        await pipeline(
          Readable.fromWeb(body as import("node:stream/web").ReadableStream),
          counter,
          createWriteStream(pendingPath, { flags: "wx", mode: 0o644 }),
        );
        if (!sizeBytes)
          throw new FileInputError("Empty files cannot be uploaded.");
        if (declaredSize !== undefined && declaredSize !== sizeBytes)
          throw new FileInputError(
            "The upload was incomplete. Please try again.",
          );
        // Unknown or truncated formats remain opaque downloads; never trust a supplied MIME type.
        const detected = await fileTypeFromFile(pendingPath).catch(() => undefined)
          ?? await detectTextFile(pendingPath, filename);
        const ext =
          detected?.ext && /^[a-z0-9]+$/.test(detected.ext)
            ? detected.ext
            : "bin";
        const storageKey = `${new Date().toISOString().slice(0, 10)}/${id}.${ext}`;
        const finalPath = pathFor(storageKey);
        await mkdir(dirname(finalPath), { recursive: true });
        await rename(pendingPath, finalPath);
        // Retain the final path even if the project was archived while uploading.
        await db
          .update(file)
          .set({
            storageKey,
            sizeBytes,
            contentType: detected?.mime ?? "application/octet-stream",
          })
          .where(eq(file.id, id));
        return await db.transaction(async (tx) => {
          const p = await member(tx, userId, projectId, true);
          const [ready] = await tx
            .update(file)
            .set({ status: "ready", externalId: options?.imported?.externalId, createdAt: options?.imported?.createdAt })
            .where(eq(file.id, id))
            .returning();
          const [association] = await tx
            .insert(projectFile)
            .values({ projectId, fileId: id, externalId: options?.imported?.externalId })
            .returning();
          await tx.insert(projectHistory).values({
            projectId,
            actorUserId: userId,
            entityType: "project_file",
            entityId: association!.id,
            changes: {
              file: { before: null, after: { fileId: id, filename } },
            },
          });
          // Same transaction: if the issue was deleted or archived meanwhile,
          // the file is never published and the upload is marked failed.
          if (attachTo)
            await attachInTx(tx, userId, {
              projectId,
              issueId: attachTo,
              sourceProjectId: projectId,
              projectFileId: association!.id,
            }, options?.imported);
          return {
            ...fileSummary(ready!),
            projectFileId: association!.id,
            projectId,
            projectName: p.name,
          } satisfies ProjectFileSummary;
        });
      } catch (cause) {
        // Bytes and records are retained, including partial/failed uploads. No automatic purge.
        await db
          .update(file)
          .set({ status: "failed" })
          .where(and(eq(file.id, id), eq(file.status, "pending")))
          .catch(() => {});
        throw cause;
      }
    },
    async library(
      userId: string,
      input: {
        projectId?: string | undefined;
        search?: string | undefined;
        offset: number;
      },
    ): Promise<FilePage> {
      return db.transaction(async (tx) => {
        if (input.projectId) await member(tx, userId, input.projectId);
        const search = input.search?.trim().replace(/[\\%_]/g, "\\$&");
        const rows = await tx
          .select({ file, association: projectFile, projectName: project.name })
          .from(projectFile)
          .innerJoin(file, eq(file.id, projectFile.fileId))
          .innerJoin(project, eq(project.id, projectFile.projectId))
          .innerJoin(
            projectMember,
            and(
              eq(projectMember.projectId, project.id),
              eq(projectMember.userId, userId),
            ),
          )
          .where(
            and(
              visibleFile,
              input.projectId
                ? eq(project.id, input.projectId)
                : eq(project.state, "active"),
              search ? ilike(file.filename, `%${search}%`) : undefined,
            ),
          )
          .orderBy(desc(file.createdAt), asc(projectFile.id))
          .limit(51)
          .offset(input.offset);
        return {
          files: rows
            .slice(0, 50)
            .map(({ file: row, association, projectName }) => ({
              ...fileSummary(row),
              projectFileId: association.id,
              projectId: association.projectId,
              projectName,
            })),
          nextOffset: rows.length > 50 ? input.offset + 50 : null,
        };
      });
    },
    async attachments(userId: string, projectId: string, issueId: string) {
      return db.transaction(async (tx) => {
        await member(tx, userId, projectId);
        const [owner] = await tx
          .select({ id: issue.id, description: issue.description })
          .from(issue)
          .where(and(eq(issue.id, issueId), eq(issue.projectId, projectId)));
        if (!owner) throw new ProjectAccessError("Issue not found.");
        const rows = await tx
          .select({
            file,
            association: projectFile,
            attachment: issueAttachment,
            projectName: project.name,
          })
          .from(issueAttachment)
          .innerJoin(
            projectFile,
            eq(projectFile.id, issueAttachment.projectFileId),
          )
          .innerJoin(file, eq(file.id, projectFile.fileId))
          .innerJoin(project, eq(project.id, projectFile.projectId))
          .where(
            and(
              eq(issueAttachment.issueId, issueId),
              visibleFile,
              isNull(issueAttachment.deletedAt),
            ),
          )
          .orderBy(asc(issueAttachment.position), asc(issueAttachment.id));
        const comments = await tx.select({ id: schema.issueComment.id, body: schema.issueComment.body }).from(schema.issueComment)
          .where(eq(schema.issueComment.issueId, issueId));
        const records = await tx.select({ localId: schema.integrationRecord.localId, kind: schema.integrationRecord.kind, remote: schema.integrationRecord.remoteHash })
          .from(schema.integrationRecord)
          .innerJoin(schema.jiraIntegration, eq(schema.jiraIntegration.id, schema.integrationRecord.integrationId))
          .where(and(eq(schema.jiraIntegration.projectId, projectId), inArray(schema.integrationRecord.localId, [issueId, ...comments.map((c) => c.id)])));
        const candidates = rows.map((r) => ({ id: r.association.id, externalId: r.association.externalId, filename: r.file.filename }));
        const description = new Set<string>();
        const commentIds = new Map<string, string[]>();
        const descriptionReferences = projectFileReferences(owner.description);
        for (const row of rows) {
          if (descriptionReferences.has(projectFileURL(row.association.projectId, row.association.id))) description.add(row.association.id);
          if (!row.association.externalId?.startsWith("yandex:")) continue;
          const externalId = row.association.externalId.split(":").at(-1);
          if (trackerImages(owner.description).some(image => image.id === externalId)) description.add(row.association.id);
          for (const comment of comments) {
            const text = comment.body.map(node => node.type === "text" ? node.text : "").join("");
            if (trackerImages(text).some(image => image.id === externalId))
              commentIds.set(row.association.id, [...(commentIds.get(row.association.id) ?? []), comment.id]);
          }
        }

        const nativeLinks = comments.length ? await tx.select().from(schema.commentAttachment)
          .where(and(eq(schema.commentAttachment.projectId, projectId), isNull(schema.commentAttachment.deletedAt), inArray(schema.commentAttachment.commentId, comments.map((c) => c.id)))) : [];
        for (const link of nativeLinks) {
          if (comments.some((c) => c.id === link.commentId))
            commentIds.set(link.projectFileId, [...(commentIds.get(link.projectFileId) ?? []), link.commentId]);
        }
        for (const record of records) {
          if (record.localId !== issueId && !comments.some((c) => c.id === record.localId)) continue;
          let document: unknown;
          try { document = JSON.parse(record.remote ?? "null"); } catch { continue; }
          if (record.kind === "issue") document = (document as { description?: unknown })?.description;
          else if (record.kind !== "comment") continue;
          for (const id of referencedAttachmentIds(document, candidates)) {
            if (record.kind === "issue") description.add(id);
            else commentIds.set(id, [...new Set([...(commentIds.get(id) ?? []), record.localId])]);
          }
        }
        const commentFiles = nativeLinks.length ? await tx.select({ file, association: projectFile, projectName: project.name })
          .from(projectFile).innerJoin(file, eq(file.id, projectFile.fileId))
          .innerJoin(project, eq(project.id, projectFile.projectId))
          .where(and(visibleFile, inArray(projectFile.id, nativeLinks.map((l) => l.projectFileId)))) : [];
        const extra = commentFiles.filter((f) => !rows.some((r) => r.association.id === f.association.id)).map(({file: row, association, projectName}) => ({
          ...fileSummary(row), projectFileId: association.id, projectId, projectName,
          attachmentId: `comment:${association.id}`, position: 0, canUnlink: false,
          inDescription: false, commentIds: commentIds.get(association.id) ?? [],
          attachedAt: row.createdAt.toISOString(),
        }));
        return [...rows.map(
          ({ file: row, association, attachment, projectName }) => ({
            ...fileSummary(row),
            projectFileId: association.id,
            projectId,
            projectName,
            attachmentId: attachment.id,
            inDescription: description.has(association.id),
            inlineExternalId: association.externalId?.startsWith("yandex:") ? association.externalId.split(":").at(-1) : undefined,
            commentIds: commentIds.get(association.id) ?? [],
            attachedAt: (attachment.externalId ? row.createdAt : attachment.createdAt).toISOString(),
            position: attachment.position,
          }),
        ), ...extra];
      });
    },
    async link(
      userId: string,
      input: {
        projectId: string;
        issueId: string;
        sourceProjectId: string;
        projectFileId: string;
      },
      imported?: ImportedFile,
    ) {
      return db.transaction(async (tx) => {
        // Stable project lock order protects cross-project reuse from deadlocks and revoked access.
        for (const projectId of [
          ...new Set([input.projectId, input.sourceProjectId]),
        ].sort())
          await member(tx, userId, projectId, projectId === input.projectId);
        return attachInTx(tx, userId, input, imported);
      });
    },
    async unlink(
      userId: string,
      input: { projectId: string; issueId: string; attachmentId: string },
    ) {
      return db.transaction(async (tx) => {
        await member(tx, userId, input.projectId, true);
        await editableIssue(tx, input.projectId, input.issueId);
        const [row] = await tx
          .select({ attachment: issueAttachment, file })
          .from(issueAttachment)
          .innerJoin(
            projectFile,
            eq(projectFile.id, issueAttachment.projectFileId),
          )
          .innerJoin(file, eq(file.id, projectFile.fileId))
          .where(
            and(
              eq(issueAttachment.id, input.attachmentId),
              eq(issueAttachment.issueId, input.issueId),
              eq(issueAttachment.projectId, input.projectId),
            ),
          );
        if (!row) throw new ProjectAccessError("Attachment not found.");
        if (row.attachment.deletedAt) return;
        await tx
          .update(issueAttachment)
          .set({ deletedAt: new Date() })
          .where(eq(issueAttachment.id, input.attachmentId));
        await tx.insert(issueHistory).values({
          issueId: input.issueId,
          entityType: "attachment",
          entityId: input.attachmentId,
          actorUserId: userId,
          action: "deleted",
          changes: {
            attachment: {
              before: {
                filename: row.file.filename,
                fileId: row.file.id,
                projectFileId: row.attachment.projectFileId,
              },
              after: null,
            },
          },
        });
      });
    },
    async download(userId: string, projectId: string, projectFileId: string) {
      const row = await db.transaction(async (tx) => {
        await member(tx, userId, projectId);
        const [row] = await tx
          .select({ file })
          .from(projectFile)
          .innerJoin(file, eq(file.id, projectFile.fileId))
          .where(
            and(
              eq(projectFile.id, projectFileId),
              eq(projectFile.projectId, projectId),
              visibleFile,
            ),
          );
        if (!row) throw new ProjectAccessError("File not found.");
        return row.file;
      });
      const path = pathFor(row.storageKey);
      const metadata = await stat(path).catch(() => null);
      if (!metadata?.isFile() || metadata.size !== row.sizeBytes)
        throw new FileUnavailableError("File contents are unavailable.");
      // Older uploads have opaque metadata. Repair it after checking the bytes
      // so a ranged preview and subsequent downloads report the same type.
      if (row.contentType === "application/octet-stream" && textFileFormat(row.filename)) {
        const detected = await detectTextFile(path, row.filename);
        if (detected) {
          await db.update(file).set({ contentType: detected.mime })
            .where(and(eq(file.id, row.id), eq(file.contentType, row.contentType)));
          row.contentType = detected.mime;
        }
      }
      return { ...fileSummary(row), path, storageKey: row.storageKey };
    },
  };
}
export type FileService = ReturnType<typeof createFileService>;
