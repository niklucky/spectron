import { useEffect, useRef, useState } from "react";
import { Feedback, Note, Pill, SettingsSection } from "@spectron/frontend";
import { Button } from "@spectron/frontend/components/ui/button";
import { Field, Input, Select } from "@spectron/frontend/components/ui/input";
import { SENTRY_DEFAULT_BASE_URL, type SentryConnection } from "@spectron/shared";
import { trpc } from "./lib/trpc";

const regions = [
  { value: SENTRY_DEFAULT_BASE_URL, label: "sentry.io" },
  { value: "https://us.sentry.io", label: "us.sentry.io" },
  { value: "https://de.sentry.io", label: "de.sentry.io (EU)" },
];
const when = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const projectList = (c: SentryConnection) => (c.projects.length ? c.projects.join(", ") : "All projects");
const status = (c: SentryConnection) =>
  c.connected ? (c.failed.length ? "Sync errors" : "Connected") : c.linkedIssues ? "Disconnected" : "Waiting for token";

/** A project's Sentry integrations. Each is created first, so its webhook URL can go into Sentry, then connected with the token and client secret. */
export function SentrySettings({
  projectId,
  onBusyChange,
}: {
  projectId: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const [integrations, setIntegrations] = useState<SentryConnection[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const lock = useRef(false);

  const load = async () => {
    const rows = await trpc.sentry.list.query({ projectId });
    setIntegrations(rows);
    return rows;
  };
  useEffect(() => {
    let active = true;
    trpc.sentry.list.query({ projectId })
      .then((rows) => {
        if (!active) return;
        setIntegrations(rows);
        setSelected(rows.length === 1 ? rows[0]!.id : rows.length ? null : "new");
      })
      .catch((e) => active && setError(e instanceof Error ? e.message : "Could not load Sentry settings."))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [projectId]);

  async function run(action: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    onBusyChange(true);
    setError("");
    setFeedback("");
    try {
      setFeedback(await action());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save Sentry settings.");
    } finally {
      lock.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }
  const select = (id: string | null) => { setError(""); setFeedback(""); setSelected(id); };

  if (loading) return <p role="status" className="text-sm text-ink-3">Loading Sentry settings…</p>;
  const current = integrations.find((c) => c.id === selected);
  return (
    <>
      {integrations.length > 0 && (
        <SettingsSection
          title="Sentry integrations"
          description="Each one is an internal integration in a Sentry organization. New errors in its Sentry projects arrive here as issues."
        >
          <ul className="overflow-hidden rounded-xl hairline">
            {integrations.map((c) => (
              <li key={c.id} className="[&+&]:hairline-t">
                <button
                  type="button"
                  disabled={busy}
                  aria-current={c.id === selected || undefined}
                  onClick={() => select(c.id === selected ? null : c.id)}
                  className="flex w-full items-center gap-3 px-3 py-2.5 text-left transition-colors enabled:hover:bg-surface-2 aria-[current]:bg-surface-2"
                >
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-sm font-medium text-ink">{c.organization}</span>
                    <span className="truncate text-sm text-ink-2">
                      {projectList(c)} · {c.linkedIssues === 1 ? "1 issue" : `${c.linkedIssues} issues`}
                    </span>
                  </span>
                  <Pill tone={c.connected && !c.failed.length ? "ok" : "warn"}>{status(c)}</Pill>
                </button>
              </li>
            ))}
          </ul>
          <div>
            <Button variant="secondary" disabled={busy || selected === "new"} onClick={() => select("new")}>Add integration</Button>
          </div>
        </SettingsSection>
      )}
      {selected === "new" ? (
        <NewIntegration
          projectId={projectId}
          busy={busy}
          error={error}
          onCancel={integrations.length ? () => select(null) : undefined}
          onCreate={(input) => run(async () => {
            const created = await trpc.sentry.create.mutate(input);
            await load();
            setSelected(created.id);
            return "Created. Set it up in Sentry with the steps below, then come back with the token and client secret.";
          })}
        />
      ) : current ? (
        <Integration
          key={current.id}
          projectId={projectId}
          integration={current}
          busy={busy}
          error={error}
          feedback={feedback}
          onFeedback={setFeedback}
          run={run}
          onSaved={async () => { await load(); }}
          onRemoved={async () => {
            const rows = await load();
            setSelected(rows.length ? null : "new");
          }}
        />
      ) : (
        <Feedback error={error} feedback={feedback} />
      )}
    </>
  );
}

function Settings({
  organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy, fixed = false,
}: {
  organization: string; setOrganization: (v: string) => void;
  baseUrl: string; setBaseUrl: (v: string) => void;
  projects: string; setProjects: (v: string) => void;
  busy: boolean;
  /** Issues came in: their links belong to this organization and region. */
  fixed?: boolean;
}) {
  return (
    <>
      <Field label="Organization slug" hint={fixed ? "Fixed once issues came in. Add another integration for a different organization." : "acme in acme.sentry.io"}>
        <Input value={organization} onChange={(e) => setOrganization(e.target.value)} disabled={busy || fixed} required maxLength={64} autoComplete="off" />
      </Field>
      <Field label="Region">
        <Select value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={busy || fixed}>
          {regions.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </Select>
      </Field>
      <Field label="Sentry projects" hint="Project slugs, separated by commas. Leave empty for every project." className="sm:col-span-2">
        <Input value={projects} onChange={(e) => setProjects(e.target.value)} disabled={busy} placeholder="web, api" autoComplete="off" />
      </Field>
    </>
  );
}
const slugs = (value: string) => value.split(/[\s,]+/).filter(Boolean);

function NewIntegration({
  projectId, busy, error, onCreate, onCancel,
}: {
  projectId: string;
  busy: boolean;
  error: string;
  onCreate: (input: { projectId: string; baseUrl: string; organization: string; projects: string[] }) => void;
  onCancel: (() => void) | undefined;
}) {
  const [organization, setOrganization] = useState("");
  const [baseUrl, setBaseUrl] = useState(SENTRY_DEFAULT_BASE_URL);
  const [projects, setProjects] = useState("");
  return (
    <SettingsSection
      title="New Sentry integration"
      description="Create it here first to get its webhook URL. Then you set it up in Sentry and come back with the token and client secret."
    >
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => { e.preventDefault(); onCreate({ projectId, baseUrl, organization, projects: slugs(projects) }); }}
      >
        <Settings {...{ organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy }} />
        <div className="flex items-center gap-2 sm:col-span-2">
          <Button type="submit" disabled={busy}>Create</Button>
          {onCancel && <Button variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>}
        </div>
      </form>
      <Feedback error={error} />
    </SettingsSection>
  );
}

function Integration({
  projectId, integration: c, busy, error, feedback, onFeedback, run, onSaved, onRemoved,
}: {
  projectId: string;
  integration: SentryConnection;
  busy: boolean;
  error: string;
  feedback: string;
  onFeedback: (text: string) => void;
  run: (action: () => Promise<string>) => Promise<void>;
  onSaved: () => Promise<void>;
  onRemoved: () => Promise<void>;
}) {
  const [organization, setOrganization] = useState(c.organization);
  const [baseUrl, setBaseUrl] = useState(c.baseUrl);
  const [projects, setProjects] = useState(c.projects.join(", "));
  const [token, setToken] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const webhookUrl = `${window.location.origin}${c.webhookPath}`;
  const copy = () => void navigator.clipboard.writeText(webhookUrl).then(() => onFeedback("Webhook URL copied."));

  const save = () => run(async () => {
    await trpc.sentry.save.mutate({
      projectId,
      id: c.id,
      baseUrl,
      organization,
      projects: slugs(projects),
      ...(token.trim() ? { token: token.trim() } : {}),
      ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
    });
    const connecting = !c.connected && !!(token.trim() || clientSecret.trim());
    setToken("");
    setClientSecret("");
    await onSaved();
    return connecting ? "Connected. New Sentry issues will arrive here." : c.connected ? "Changes saved." : "Changes saved. Add the token and client secret to connect.";
  });
  const disconnect = () => run(async () => {
    await trpc.sentry.disconnect.mutate({ projectId, id: c.id });
    await onSaved();
    return "Disconnected. Issues already created stay in the project.";
  });
  const remove = () => run(async () => {
    await trpc.sentry.remove.mutate({ projectId, id: c.id });
    await onRemoved();
    return "Integration deleted.";
  });

  const webhook = (
    <div className="flex min-w-0 items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-md bg-surface-2 px-2.5 py-1.5 text-sm text-ink">{webhookUrl}</code>
      <Button variant="secondary" icon="copy" onClick={copy}>Copy</Button>
    </div>
  );
  return (
    <>
      {!c.connected && (
        <SettingsSection
          title="Set it up in Sentry"
          description="Spectron connects through an internal integration in your Sentry organization."
        >
          <ol className="flex max-w-[64ch] list-decimal flex-col gap-2 pl-5 text-sm leading-relaxed text-ink-2">
            <li>In Sentry, open Settings → Developer Settings → Custom Integrations, then Create New Integration → <strong className="font-medium text-ink">Internal Integration</strong>.</li>
            <li className="flex flex-col gap-1.5">Paste this as its Webhook URL:{webhook}</li>
            <li>Under Permissions, set Issue &amp; Event to Read &amp; Write and Project to Read. Under Webhooks, tick <strong className="font-medium text-ink">issue</strong>. Save.</li>
            <li>The integration's page now shows a token under Tokens and a client secret under Credentials. Copy both into the form below.</li>
          </ol>
          <Note>Come back here with the token and client secret. Until then, Spectron rejects this integration's webhooks.</Note>
        </SettingsSection>
      )}
      <SettingsSection
        title={c.connected ? "Connection" : "Token and client secret"}
        description={c.connected ? `${c.organization} · ${projectList(c)}` : "From the integration you created in Sentry."}
      >
        <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label="Token" hint={c.connected ? "Saved. Enter a new one to replace it." : undefined}>
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} disabled={busy} placeholder={c.connected ? "••••••••" : ""} autoComplete="off" />
          </Field>
          <Field label="Client secret" hint={c.connected ? "Saved. Enter a new one to replace it." : undefined}>
            <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} disabled={busy} placeholder={c.connected ? "••••••••" : ""} autoComplete="off" />
          </Field>
          <Settings {...{ organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy }} fixed={c.linkedIssues > 0} />
          <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={busy}>{c.connected ? "Save changes" : token.trim() || clientSecret.trim() ? "Connect" : "Save"}</Button>
            {c.connected ? (
              <Button variant="ghost" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            ) : c.linkedIssues === 0 ? (
              <Button variant="ghost" disabled={busy} onClick={() => void remove()}>Delete</Button>
            ) : null}
          </div>
        </form>
        <Feedback error={error} feedback={feedback} />
      </SettingsSection>
      {c.connected && (
        <SettingsSection
          title="Webhook"
          description="Sentry sends new issues and status changes here. Requests are checked against the client secret."
        >
          {webhook}
          <Note>
            {c.lastDeliveryAt ? `Last event received ${when(c.lastDeliveryAt)}.` : "No events received yet."}{" "}
            {c.linkedIssues === 1 ? "1 issue comes from Sentry." : `${c.linkedIssues} issues come from Sentry.`}
          </Note>
        </SettingsSection>
      )}
      {c.connected && (
        <SettingsSection
          title="Status sync"
          description="Resolving an issue in either place resolves it in the other. Done resolves it in Sentry, a cancelled state archives it, and other states reopen it. If an error comes back, Sentry reopens the issue here."
        >
          {c.failed.length ? (
            <>
            <ul className="flex flex-col text-sm">
              {c.failed.map((f) => (
                <li key={f.key} className="flex flex-col gap-0.5 py-2 [&+&]:hairline-t">
                  <span className="text-ink"><span className="font-medium">{f.key}</span> {f.title}</span>
                  <span className="text-bad">{f.error}</span>
                </li>
              ))}
            </ul>
            <Note>These stopped retrying. Saving a token and client secret above tries them again, and so does moving the issue.</Note>
            </>
          ) : (
            <Note>
              {c.pending === 0
                ? "Every status change has reached Sentry."
                : c.pending === 1 ? "1 status change is on its way to Sentry." : `${c.pending} status changes are on their way to Sentry.`}
            </Note>
          )}
        </SettingsSection>
      )}
    </>
  );
}
