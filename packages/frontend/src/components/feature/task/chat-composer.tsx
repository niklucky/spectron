import { MarkdownBar, useMarkdownToolbar } from "./markdown-toolbar";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";
import { useUnsavedChanges } from "../../../hooks/use-unsaved-changes";
import {
  agentCommands,
  commentBodyFromText,
  createId,
  moveMentionRanges,
  localAppLaunch,
  localAppName,
  type LocalHandoffActions,
  projectFileURL,
  type AgentCommand,
  type AgentIdentity,
  type AgentRunActions,
  type GitRepository,
  type ProjectFileSummary,
  type ProjectMemberSummary,
  type ReviewTarget,
} from "@spectron/shared";
import { preferredLocalRepositoryId, readLocalWorkspace } from "../../../lib/local-workspace";
import { isT3Preview } from "../../../lib/local-app-launch";
import { AttachmentMarkdown } from "./attachment-markdown";
import { backgroundFilePaste, clipboardFiles, fileLink, uploadedLinkInsertion } from "./attachment-input";
import { fileDropOutline, useFileDrop } from "./use-file-drop";
import { IconButton } from "../../ui/button";
import { Icon, type IconName } from "../../ui/icon";
import { Menu } from "../../ui/menu";
import { Avatar } from "../../ui/avatar";
import { Chip, Pill } from "../../ui/pill";
import { ComposerShell, SendButton } from "../../ui/chat";
import { cn } from "../../ui/cn";
import { useDictation } from "./use-dictation";
import { AttachmentPreview, FilePicker } from "./issue-files";
import type { CommentContext } from "./issue-comments";

const commandInfo: Record<
  Exclude<AgentCommand, "discuss">,
  { description: string; icon: IconName; writes: boolean }
> = {
  "review-issue": { description: "Find unclear requirements, missing cases, open questions", icon: "chat", writes: false },
  "rewrite-issue": { description: "Propose a better title, description and fields", icon: "edit", writes: false },
  "create-plan": { description: "Implementation plan and how to verify it", icon: "files", writes: false },
  implement: { description: "Write the code, run checks, push a branch, open a draft PR", icon: "pr", writes: true },
  "review-code": { description: "Review a PR against the issue; findings stay as drafts", icon: "check-circle", writes: false },
};

const popoverClass =
  "absolute bottom-[calc(100%+8px)] left-3 z-20 w-[min(380px,calc(100%-24px))] rounded-xl bg-surface p-1.5 shadow-pop hairline";
const optionClass =
  "grid w-full grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none";

/**
 * Conversation composer: text, mentions, agent commands, repositories,
 * attachments and dictation. Mirrors the comment editor's submit rules.
 */
export type CommentFileDrop = Ref<(files: File[]) => void>;

export function ChatComposer({
  context,
  agentActions,
  handoffActions,
  currentUserId = "",
  parentId = null,
  onSent,
  revealComposer,
  panelDropRef,
}: {
  context: CommentContext;
  agentActions?: AgentRunActions | undefined;
  handoffActions?: LocalHandoffActions | undefined;
  currentUserId?: string;
  parentId?: string | null;
  onSent?: () => void;
  revealComposer?: (() => boolean) | undefined;
  panelDropRef?: CommentFileDrop | undefined;
}) {
  const [agents, setAgents] = useState<AgentIdentity[]>([]),
    [repositories, setRepositories] = useState<GitRepository[]>([]);
  const [agentId, setAgentId] = useState(""),
    [command, setCommand] = useState<AgentCommand>("discuss"),
    [serverRepositoryIds, setServerRepositoryIds] = useState<string[]>([]),
    [localRepositoryIds, setLocalRepositoryIds] = useState<string[]>([]);
  const agent = agents.find((a) => a.id === agentId);
  const repositoryIds = agent?.localApp ? localRepositoryIds : serverRepositoryIds;
  const setRepositoryIds = agent?.localApp ? setLocalRepositoryIds : setServerRepositoryIds;
  const [reviewBranch, setReviewBranch] = useState("");
  const [reviewTargets, setReviewTargets] = useState<ReviewTarget[]>([]);
  const [reviewWorkspaceId, setReviewWorkspaceId] = useState("");
  const [agentError, setAgentError] = useState("");
  const requestId = useRef(createId());
  useEffect(() => {
    if (!agentActions || command !== "review-code" || agents.find(a => a.id === agentId)?.localApp) return;
    let alive = true;
    void agentActions.reviewTargets(context.scope).then(
      (targets) => {
        if (!alive) return;
        setReviewTargets(targets);
        setReviewWorkspaceId((id) =>
          targets.some((t) => t.workspaceId === id) ? id : targets.length === 1 ? targets[0]!.workspaceId : "",
        );
      },
      (e) => {
        if (alive) setAgentError(e instanceof Error ? e.message : "Could not load PR/MRs.");
      },
    );
    return () => {
      alive = false;
    };
  }, [agentActions, command, context.scope.projectId, context.scope.issueId, agentId, agents]);
  useEffect(() => {
    if (!agentActions) return;
    let alive = true;
    void Promise.all([
      agentActions.available(context.scope.projectId),
      agentActions.repositories(context.scope.projectId),
    ]).then(
      ([a, repos]) => {
        if (alive) {
          setAgents(a);
          setRepositories(repos);
          setServerRepositoryIds(repos.filter((r) => repos.length === 1 || r.isDefault).map((r) => r.id));
        }
      },
      (e) => {
        if (alive) setAgentError(e instanceof Error ? e.message : "Agent settings could not load.");
      },
    );
    return () => {
      alive = false;
    };
  }, [agentActions, context.scope.projectId]);

  const [draft, setDraft] = useState<{ text: string; mentions: ReturnType<typeof moveMentionRanges> }>({ text: "", mentions: [] }),
    [files, setFiles] = useState<ProjectFileSummary[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [status, setStatus] = useState(""),
    [picker, setPicker] = useState(false),
    [caret, setCaret] = useState(0),
    [dismissed, setDismissed] = useState(false),
    [preview, setPreview] = useState(false);
  useUnsavedChanges(draft.text.trim() !== "" || files.length > 0);
  const [language, setLanguage] = useState(() => (navigator.language.startsWith("ru") ? "ru-RU" : "en-US"));
  const voice = useDictation((text) =>
    setDraft((previous) => {
      const next = `${previous.text}${previous.text ? " " : ""}${text}`.slice(0, 100000);
      return { text: next, mentions: moveMentionRanges(previous.text, next, previous.mentions) };
    }),
  );
  const area = useRef<HTMLTextAreaElement>(null),
    upload = useRef<HTMLInputElement>(null),
    active = useRef(true);
  const markdown = useMarkdownToolbar(area, ({ text, mentions, start }) => {
    setDraft({ text, mentions });
    setCaret(start);
    setDismissed(true);
  }, { mentions: draft.mentions, disabled: busy || voice.listening || preview, enterSends: true });
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [draft.text, preview]);

  const match = !dismissed ? /(?:^|\s)@([^@\s]*)$/.exec(draft.text.slice(0, caret)) : null;
  const people = match
    ? context.members.filter((m) => `${m.name} ${m.email}`.toLowerCase().includes(match[1]!.toLowerCase())).slice(0, 8)
    : [];
  const matchingAgents = match ? agents.filter((a) => a.name.toLowerCase().includes(match[1]!.toLowerCase())) : [];
  const slash = agentActions ? /(?:^|\s)\/([^\s]*)$/.exec(draft.text.slice(0, caret)) : null;
  const slashCommands = slash
    ? agentCommands.filter((c) => c !== "discuss" && c.startsWith(slash[1]!.toLowerCase()))
    : [];

  function setText(text: string, extra?: (m: typeof draft.mentions) => typeof draft.mentions) {
    setDraft((previous) => {
      const mentions = moveMentionRanges(previous.text, text, previous.mentions);
      return { text, mentions: extra ? extra(mentions) : mentions };
    });
  }
  function selectMention(person: ProjectMemberSummary) {
    if (!match) return;
    const start = caret - match[1]!.length - 1,
      token = `@${person.name}`,
      text = draft.text.slice(0, start) + token + " " + draft.text.slice(caret);
    setText(text, (mentions) => [
      ...mentions.filter((m) => m.end <= start || m.start >= start + token.length),
      { start, end: start + token.length, userId: person.id, label: person.name },
    ]);
    setDismissed(true);
    const end = start + token.length + 1;
    setCaret(end);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(end, end);
    });
  }
  function selectAgent(a: AgentIdentity) {
    setAgentId(a.id);
    if (a.localApp) {
      const workspace = readLocalWorkspace(currentUserId, context.scope.projectId);
      const repositoryId = preferredLocalRepositoryId(workspace, repositories);
      setLocalRepositoryIds(repositoryId ? [repositoryId] : []);
    }
    if (match) {
      const start = caret - match[1]!.length - 1;
      setText(draft.text.slice(0, start) + draft.text.slice(caret));
      setCaret(start);
    }
    setDismissed(true);
    area.current?.focus();
  }
  function selectCommand(c: AgentCommand) {
    setCommand(c);
    if (slash) {
      const start = caret - slash[1]!.length - 1;
      setText(draft.text.slice(0, start) + draft.text.slice(caret));
      setCaret(start);
    }
    area.current?.focus();
  }
  function insertToken(token: string) {
    const el = area.current;
    const pos = el?.selectionStart ?? draft.text.length;
    const before = draft.text.slice(0, pos);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const text = before + prefix + token + draft.text.slice(pos);
    setText(text);
    const next = pos + prefix.length + token.length;
    setCaret(next);
    setDismissed(false);
    setPreview(false);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(next, next);
    });
  }
  async function uploadFiles(selected: File[], onUploaded?: (files: ProjectFileSummary[]) => void) {
    if (!selected.length || busy) return;
    setBusy(true);
    setError("");
    const uploaded: ProjectFileSummary[] = [];
    try {
      if (files.length + selected.length > 20) throw new Error("Attach up to 20 files per message.");
      const limits = await context.files.limits();
      for (const f of selected) {
        if (!active.current) break;
        if (!f.size || f.size > limits.maxBytes)
          throw new Error(`${f.name}: choose a non-empty file up to ${Math.round(limits.maxBytes / 1024 / 1024)} MB.`);
        setStatus(`Uploading ${f.name}…`);
        const result = await context.files.upload(context.scope.projectId, f);
        if (active.current) {
          uploaded.push(result);
          setFiles((previous) => [...previous, result]);
        }
      }
    } catch (cause) {
      if (active.current) setError(cause instanceof Error ? cause.message : "Upload failed.");
    } finally {
      if (active.current) {
        setBusy(false);
        setStatus("");
        try { onUploaded?.(uploaded); }
        catch (cause) { setError((cause as Error).message); }
      }
    }
  }
  const isComment = !agentId && command === "discuss";
  const canAttachFromPanel = !busy && !voice.listening && isComment && !!revealComposer;
  function attachFromPanel(files: File[]) {
    if (!canAttachFromPanel || !revealComposer?.()) return false;
    setPreview(false);
    void uploadFiles(files, () => requestAnimationFrame(() => area.current?.focus()));
    return true;
  }
  useImperativeHandle(canAttachFromPanel ? panelDropRef : undefined, () => attachFromPanel);
  const pasteIntoComment = useEffectEvent((event: ClipboardEvent) => {
    if (!canAttachFromPanel) return;
    const files = backgroundFilePaste(event);
    if (files.length && attachFromPanel(files)) event.preventDefault();
  });
  const receiveBackgroundPaste = !!revealComposer;
  useEffect(() => {
    if (!receiveBackgroundPaste) return;
    const paste = (event: ClipboardEvent) => pasteIntoComment(event);
    window.addEventListener("paste", paste);
    return () => window.removeEventListener("paste", paste);
  }, [receiveBackgroundPaste]);
  function uploadInline(selected: File[], editor: HTMLTextAreaElement) {
    if (voice.listening) return;
    if (!isComment) {
      void uploadFiles(selected);
      return;
    }
    void uploadFiles(selected, uploadedLinkInsertion(editor, (text, caret) => {
      setText(text);
      setCaret(caret);
      setDismissed(false);
    }));
  }
  const ownDropArea = !panelDropRef || !canAttachFromPanel;
  const { dragging, dropHandlers } = useFileDrop(() => !busy, uploadFiles);
  const canSend = !!draft.text.trim() || !!files.length;
  const hint = agent
    ? agent.localApp
      ? agent.localApp === "codex" ? "opens a Codex draft with issue context" : "opens T3 Code · copy and paste the summary"
      : command === "discuss"
      ? "discussion with code access"
      : command === "implement"
        ? "opens a draft PR per repository"
        : command === "review-code"
          ? reviewWorkspaceId
            ? "reviews the selected PR"
            : "reviews a branch"
          : "reads code"
    : command !== "discuss"
      ? "choose an agent to run this command"
      : undefined;

  return (
    <div className="relative">
      <ComposerShell
        className={cn(ownDropArea && dragging && fileDropOutline)}
        {...(ownDropArea ? dropHandlers : {})}
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || voice.listening || !canSend) return;
          setBusy(true);
          setError("");
          setStatus("");
          try {
            if (agentActions && command !== "discuss" && !agentId) throw new Error("Select an agent for this command.");
            // A comment draft can become an agent request after files were pasted.
            const agentMessage = agentId
              ? files.reduce((text, file) => text.replaceAll(fileLink(file), () => file.filename), draft.text)
              : draft.text;
            if (agent?.localApp) {
              if (!handoffActions) throw new Error("Local app handoffs are unavailable.");
              if (repositoryIds.length > 1) throw new Error("Choose one repository for this local handoff.");
              const handoff = await handoffActions.create({ ...context.scope, requestId: requestId.current, agentId, command, repositoryId: repositoryIds[0] ?? null, message: agentMessage.trim() || "Review the attached files.", fileIds: files.map(f => f.projectFileId) });
              // Persist first. The chat card keeps an explicit launch link when
              // the browser declines an asynchronous protocol navigation.
              if (isT3Preview(navigator.userAgent)) {
                setStatus("Handoff saved. T3 Code's preview cannot launch desktop apps. Use Copy app link in the chat, then paste it into Chrome or Safari's address bar.");
              } else try {
                const prepared = await handoffActions.draft({ ...context.scope, id: handoff.id });
                const workspace = readLocalWorkspace(currentUserId, context.scope.projectId, prepared.repositoryId);
                const launch = localAppLaunch(agent.localApp, prepared.summary, { path: workspace.path, originUrl: workspace.originUrl || prepared.originUrl || "" });
                if (!launch.prefilled) {
                  void navigator.clipboard.writeText(prepared.summary).then(
                    () => { if (active.current) setStatus("Summary copied. Paste it into your local app's new chat."); },
                    () => { if (active.current) setStatus("Handoff saved. Use Copy summary in the chat, then paste it into your local app."); },
                  );
                }
                window.location.assign(launch.url);
                void handoffActions.markLaunch({ ...context.scope, id: handoff.id }).catch(() => {});
              } catch {
                setStatus(`Handoff saved. Use Open ${localAppName(agent.localApp)} in the chat.`);
              }
            } else if (agentId && agentActions) {
              if (command === "review-code" && !reviewWorkspaceId && (!reviewBranch.trim() || repositoryIds.length !== 1))
                throw new Error("Select a linked PR/MR, or enter a branch and select exactly one repository.");
              if (command !== "review-code" && !repositoryIds.length) throw new Error("Select at least one project repository.");
              await agentActions.invoke({
                ...context.scope,
                requestId: requestId.current,
                agentId,
                command,
                repositoryIds:
                  command === "review-code" && reviewWorkspaceId
                    ? [reviewTargets.find((t) => t.workspaceId === reviewWorkspaceId)!.repositoryId]
                    : repositoryIds,
                ...(command === "review-code" ? (reviewWorkspaceId ? { reviewWorkspaceId } : { reviewBranch: reviewBranch.trim() }) : {}),
                message: agentMessage,
                fileIds: files.map((f) => f.projectFileId),
              });
            } else
              await context.actions.create({
                ...context.scope,
                body: commentBodyFromText(draft.text, draft.mentions),
                files: files.map((f) => ({ projectId: f.projectId, projectFileId: f.projectFileId })),
                parentId,
              });
            if (active.current) {
              context.changed();
              setDraft({ text: "", mentions: [] });
              setFiles([]);
              setAgentId("");
              setCommand("discuss");
              setReviewBranch("");
              setReviewWorkspaceId("");
              setPreview(false);
              requestId.current = createId();
              onSent?.();
            }
          } catch (cause) {
            if (active.current) setError(cause instanceof Error ? cause.message : "Could not send message.");
          } finally {
            if (active.current) setBusy(false);
          }
        }}
        overlay={
          <>
            {match && (matchingAgents.length > 0 || people.length > 0 || match[1]!.length > 0) && (
              <div className={popoverClass} aria-label="Mention a person or agent" role="listbox">
                {matchingAgents.length > 0 && <div className="label-caps flex items-center justify-between px-2.5 pt-2 pb-1"><span>Agents</span><span className="mono rounded-sm bg-accent-soft px-1.5 text-xs font-medium normal-case text-accent-ink">@{match[1]}</span></div>}
                {matchingAgents.map((a) => (
                  <button type="button" key={a.id} role="option" className={cn(optionClass, "mention-option")} onClick={() => selectAgent(a)}>
                    <Avatar name={a.name} image={a.avatar} kind="agent" size="md" />
                    <span className="min-w-0"><b className="block truncate text-base font-semibold">{a.name}</b><span className="block truncate text-sm text-ink-3">{a.localApp ? `Opens ${localAppName(a.localApp)} on this computer` : a.role}</span></span>
                    <Pill tone="accent">{a.localApp ? "Local" : "AI"}</Pill>
                  </button>
                ))}
                {people.length > 0 && <div className="label-caps px-2.5 pt-2 pb-1">People</div>}
                {people.map((person) => (
                  <button type="button" key={person.id} role="option" className={cn(optionClass, "mention-option")} onClick={() => selectMention(person)}>
                    <Avatar name={person.name} size="md" />
                    <span className="min-w-0"><b className="block truncate text-base font-semibold">{person.name}</b><span className="block truncate text-sm text-ink-3">{person.email}</span></span>
                  </button>
                ))}
                {!matchingAgents.length && !people.length && <p className="px-2.5 py-2 text-sm text-ink-3">No matching people or agents.</p>}
              </div>
            )}
            {slash && !match && slashCommands.length > 0 && (
              <div className={cn(popoverClass, "w-[min(460px,calc(100%-24px))]")} aria-label="Agent commands" role="listbox">
                <div className="label-caps flex items-center justify-between px-2.5 pt-2 pb-1">
                  <span>{agent ? `Command for ${agent.name}` : "Command · pick an agent with @"}</span>
                  <span className="mono rounded-sm bg-accent-soft px-1.5 text-xs font-medium normal-case text-accent-ink">/{slash[1]}</span>
                </div>
                {slashCommands.map((c) => {
                  const info = commandInfo[c as Exclude<AgentCommand, "discuss">];
                  return (
                    <button type="button" key={c} role="option" className={cn(optionClass, "mention-option")} onClick={() => selectCommand(c)}>
                      <span className="grid size-7 place-items-center rounded-md bg-surface-3 text-ink-2"><Icon name={info.icon} size={14} /></span>
                      <span className="min-w-0"><b className="mono block text-sm font-medium text-accent-ink">/{c}</b><span className="block truncate text-sm text-ink-3">{info.description}</span></span>
                      <Pill tone={info.writes ? "warn" : "neutral"}>{info.writes ? "writes code" : "reads code"}</Pill>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        }
        pending={
          files.length ? (
            <>
              {files.map((f) => (
                <AttachmentPreview
                  key={f.id}
                  name={f.filename}
                  size={f.sizeBytes}
                  contentType={f.contentType}
                  src={projectFileURL(f.projectId, f.projectFileId)}
                  busy={busy}
                  onRemove={() => {
                    setText(draft.text.replaceAll(fileLink(f), ""));
                    setFiles((previous) => previous.filter((item) => item.id !== f.id));
                  }}
                />
              ))}
            </>
          ) : undefined
        }
        chips={
          agentActions && (agent || command !== "discuss" || (agent && repositoryIds.length)) ? (
            <>
              {agent && <Chip onRemove={() => { setAgentId(""); setCommand("discuss"); }} removeLabel="Remove agent"><Avatar name={agent.name} image={agent.avatar} kind="agent" size="xs" className="mr-0.5 rounded-[30%]" />{agent.name}</Chip>}
              {command !== "discuss" && <Chip mono onRemove={() => setCommand("discuss")} removeLabel="Remove command">/{command}</Chip>}
              {agent && (agent.localApp || command !== "review-code" || !reviewWorkspaceId) && repositories.filter((r) => repositoryIds.includes(r.id)).map((repo) => (
                <Chip key={repo.id} tone="neutral" mono onRemove={repositories.length > 1 ? () => setRepositoryIds((ids) => ids.filter((id) => id !== repo.id)) : undefined} removeLabel={`Remove ${repo.fullName}`}>
                  <Icon name="branch" size={12} />{repo.fullName}
                </Chip>
              ))}
              {agent && repositories.length > 1 && (agent.localApp || command !== "review-code" || !reviewWorkspaceId) && (
                <Menu label="Repositories" icon="plus" className="size-6" items={repositories.map((repo) => ({ label: `${repositoryIds.includes(repo.id) ? "✓ " : ""}${repo.fullName}`, icon: "branch" as const, onSelect: () => setRepositoryIds((ids) => agent.localApp ? [repo.id] : ids.includes(repo.id) ? ids.filter((id) => id !== repo.id) : [...ids, repo.id]) }))} />
              )}
            </>
          ) : undefined
        }
        hint={hint}
        tools={
          <>
            <Menu
              label="Attach"
              icon="paperclip"
              placement="top"
              className="text-ink-3"
              disabled={busy || files.length >= 20}
              items={[
                { label: "Upload files", icon: "paperclip", onSelect: () => upload.current?.click() },
                { label: "Files from this project", icon: "files", onSelect: () => setPicker(true) },
              ]}
            />
            {agentActions && <IconButton icon="at" label="Mention an agent or person" className="text-ink-3" disabled={busy} onClick={() => insertToken("@")} />}
            {agentActions && <IconButton icon="slash" label="Agent command" className="text-ink-3" disabled={busy} onClick={() => insertToken("/")} />}
            <IconButton icon={voice.listening ? "pause" : "mic"} label={voice.listening ? "Stop dictation" : "Dictate"} className={cn("text-ink-3", voice.listening && "bg-bad-soft text-bad")} aria-pressed={voice.listening} disabled={busy} onClick={() => { setPreview(false); voice.toggle(language); }} />
            {voice.listening && (
              <select className="h-6 rounded-sm bg-transparent text-xs text-ink-3" aria-label="Dictation language" value={language} disabled={busy} onChange={(e) => setLanguage(e.target.value)}>
                <option value="en-US">EN</option>
                <option value="ru-RU">RU</option>
              </select>
            )}
            <span className="ml-auto mr-1.5 hidden text-xs text-ink-3 @min-[430px]/composer:inline">
              <kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">↵</kbd> send · <kbd className="mono rounded-sm border border-line-soft bg-surface-2 px-1 text-2xs">⇧↵</kbd> newline
            </span>
            <SendButton disabled={busy || voice.listening || !canSend} label={agent?.localApp ? `Pass to ${agent.name}` : agent && command !== "discuss" ? `Run /${command}` : "Send"} />
          </>
        }
      >
        <MarkdownBar className="px-2 pt-2" preview={preview} onPreview={setPreview}>{markdown.toolbar}</MarkdownBar>
        {preview ? (
          <div className="composer-writing-area prose-chat max-h-60 overflow-y-auto px-3.5 pt-2.5 pb-1 text-base" aria-label="Message preview">
            <AttachmentMarkdown text={draft.text || "Your message preview appears here."} files={files} />
          </div>
        ) : (
          <textarea
            ref={area}
            rows={4}
            autoFocus={parentId !== null}
            aria-label="Your message"
            maxLength={100000}
            disabled={busy || voice.listening}
            value={draft.text}
            placeholder={agent ? `Message ${agent.name}…` : "Message, @ to mention, / for a command"}
            className="composer-writing-area block w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1 text-base text-ink outline-none placeholder:text-ink-3 disabled:opacity-60"
            onChange={(event) => {
              setText(event.target.value);
              setCaret(event.target.selectionStart);
              setDismissed(false);
            }}
            onPaste={(event) => {
              const files = clipboardFiles(event.clipboardData);
              if (!files.length) return;
              event.preventDefault();
              uploadInline(files, event.currentTarget);
            }}
            onDrop={(event) => {
              if (!event.dataTransfer.types.includes("Files")) return;
              event.preventDefault();
              uploadInline(Array.from(event.dataTransfer.files), event.currentTarget);
            }}
            onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
            onKeyDown={(event) => {
              markdown.onKeyDown(event);
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !match && !(slash && slashCommands.length)) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
              if (event.key === "Escape") setDismissed(true);
              if (event.key === "ArrowDown" && (people.length || matchingAgents.length || slashCommands.length)) {
                event.preventDefault();
                event.currentTarget.closest("form")?.querySelector<HTMLButtonElement>(".mention-option")?.focus();
              }
            }}
          />
        )}
        {agent && !agent.localApp && command === "review-code" && (
          <div className="flex flex-wrap items-center gap-2 px-3.5 pb-1 text-sm">
            <select className="h-7 max-w-full rounded-md bg-surface-2 px-2 text-sm text-ink hairline" aria-label="PR/MR to review" value={reviewWorkspaceId} disabled={busy} onChange={(e) => setReviewWorkspaceId(e.target.value)}>
              <option value="">{reviewTargets.length ? "Choose a PR/MR or review a branch" : "Review a branch"}</option>
              {reviewTargets.map((t) => <option key={t.workspaceId} value={t.workspaceId}>{t.repositoryName} #{t.pull.number} · {t.pull.sourceBranch} → {t.pull.targetBranch}</option>)}
            </select>
            {!reviewWorkspaceId && (
              <input className="mono h-7 min-w-0 flex-1 rounded-md bg-surface-2 px-2 text-xs text-ink hairline placeholder:text-ink-3" value={reviewBranch} onChange={(e) => setReviewBranch(e.target.value)} maxLength={255} disabled={busy} placeholder="source branch, e.g. feature/my-change" />
            )}
          </div>
        )}
        {voice.listening && <p role="status" className="px-3.5 pb-1 text-sm text-ink-2">{voice.interim || "Listening…"}</p>}
        {(voice.error || error || agentError) && <p role="alert" className="px-3.5 pb-1 text-sm text-bad">{voice.error || error || agentError}</p>}
        {status && <p role="status" className="px-3.5 pb-1 text-sm text-ink-3">{status}</p>}
        <input ref={upload} type="file" multiple hidden aria-label="Upload attachments" onChange={async (event) => { const selected = Array.from(event.target.files ?? []); event.target.value = ""; await uploadFiles(selected); }} />
      </ComposerShell>
      {picker && (
        <FilePicker
          projectId={context.scope.projectId}
          actions={context.files}
          onClose={() => setPicker(false)}
          onSelect={async (file) => {
            setFiles((previous) => (previous.some((f) => f.id === file.id) ? previous : [...previous, file]));
            setPicker(false);
          }}
        />
      )}
    </div>
  );
}
