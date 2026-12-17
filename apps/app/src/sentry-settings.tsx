import { useEffect, useRef, useState } from "react";
import { Feedback, Note, Pill, SettingsSection } from "@spectron/frontend";
import { Button } from "@spectron/frontend/components/ui/button";
import { Field, Input, Select } from "@spectron/frontend/components/ui/input";
import { SENTRY_DEFAULT_BASE_URL, type SentryConnection, type SentryKind } from "@spectron/shared";
import { trpc } from "./lib/trpc";

const regions = [
  { value: SENTRY_DEFAULT_BASE_URL, label: "sentry.io" },
  { value: "https://us.sentry.io", label: "us.sentry.io" },
  { value: "https://de.sentry.io", label: "de.sentry.io (EU)" },
];
const when = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const projectList = (c: SentryConnection) => (c.projects.length ? c.projects.join(", ") : "All projects");
const status = (c: SentryConnection) =>
  c.connected ? (c.failed.length || c.checkError ? "Sync errors" : "Connected") : c.linkedIssues ? "Disconnected" : "Waiting for token";
const nameOf = (kind: SentryKind) => (kind === "glitchtip" ? "GlitchTip" : "Sentry");

/**
 * A project's Sentry or GlitchTip integrations. A Sentry one is created first, so its webhook URL
 * can go into Sentry, then connected with the token and client secret. A GlitchTip one is
 * connected with an API token; then its webhook URL goes into GlitchTip alerts.
 */
export function SentrySettings({
  projectId,
  kind,
  onBusyChange,
}: {
  projectId: string;
  kind: SentryKind;
  onBusyChange: (busy: boolean) => void;
}) {
  const name = nameOf(kind);
  const [integrations, setIntegrations] = useState<SentryConnection[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const lock = useRef(false);

  const load = async () => {
    const rows = (await trpc.sentry.list.query({ projectId })).filter((c) => c.kind === kind);
    setIntegrations(rows);
    return rows;
  };
  useEffect(() => {
    let active = true;
    trpc.sentry.list.query({ projectId })
      .then((all) => {
        if (!active) return;
        const rows = all.filter((c) => c.kind === kind);
        setIntegrations(rows);
        setSelected(rows.length === 1 ? rows[0]!.id : rows.length ? null : "new");
      })
      .catch((e) => active && setError(e instanceof Error ? e.message : `Could not load ${name} settings.`))
      .finally(() => active && setLoading(false));
    return () => { active = false; };
  }, [projectId, kind, name]);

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
      setError(e instanceof Error ? e.message : `Could not save ${name} settings.`);
    } finally {
      lock.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  }
  const select = (id: string | null) => { setError(""); setFeedback(""); setSelected(id); };

  if (loading) return <p role="status" className="text-sm text-ink-3">Loading {name} settings…</p>;
  const current = integrations.find((c) => c.id === selected);
  return (
    <>
      {integrations.length > 0 && (
        <SettingsSection
          title={`${name} integrations`}
          description={kind === "glitchtip"
            ? "Each one is an organization on a GlitchTip server. Issues its alerts name arrive here."
            : "Each one is an internal integration in a Sentry organization. New errors in its Sentry projects arrive here as issues."}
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
                    <span className="truncate text-sm font-medium text-ink">{kind === "glitchtip" ? `${c.organization} · ${new URL(c.baseUrl).host}` : c.organization}</span>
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
          kind={kind}
          busy={busy}
          error={error}
          onCancel={integrations.length ? () => select(null) : undefined}
          onCreate={(input) => run(async () => {
            const created = await trpc.sentry.create.mutate(input);
            await load();
            setSelected(created.id);
            return kind === "glitchtip"
              ? "Created. Connect it with an API token from GlitchTip, using the steps below."
              : "Created. Set it up in Sentry with the steps below, then come back with the token and client secret.";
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
  kind, organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy, fixed = false,
}: {
  kind: SentryKind;
  organization: string; setOrganization: (v: string) => void;
  baseUrl: string; setBaseUrl: (v: string) => void;
  projects: string; setProjects: (v: string) => void;
  busy: boolean;
  /** Issues came in: their links belong to this organization and region. */
  fixed?: boolean;
}) {
  const glitchtip = kind === "glitchtip";
  return (
    <>
      {glitchtip && (
        <Field label="GlitchTip address" hint={fixed ? "Fixed once issues came in." : undefined}>
          <Input type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={busy || fixed} required maxLength={200} placeholder="https://glitchtip.example.com" autoComplete="off" />
        </Field>
      )}
      <Field
        label="Organization slug"
        hint={fixed ? "Fixed once issues came in. Add another integration for a different organization." : glitchtip ? "acme in https://glitchtip.example.com/acme/issues" : "acme in acme.sentry.io"}
      >
        <Input value={organization} onChange={(e) => setOrganization(e.target.value)} disabled={busy || fixed} required maxLength={64} autoComplete="off" />
      </Field>
      {!glitchtip && (
        <Field label="Region">
          <Select value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={busy || fixed}>
            {regions.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
          </Select>
        </Field>
      )}
      <Field label={`${nameOf(kind)} projects`} hint="Project slugs, separated by commas. Leave empty for every project." className="sm:col-span-2">
        <Input value={projects} onChange={(e) => setProjects(e.target.value)} disabled={busy} placeholder={glitchtip ? "backend, admin" : "web, api"} autoComplete="off" />
      </Field>
    </>
  );
}
const slugs = (value: string) => value.split(/[\s,]+/).filter(Boolean);

function NewIntegration({
  projectId, kind, busy, error, onCreate, onCancel,
}: {
  projectId: string;
  kind: SentryKind;
  busy: boolean;
  error: string;
  onCreate: (input: { projectId: string; kind: SentryKind; baseUrl: string; organization: string; projects: string[] }) => void;
  onCancel: (() => void) | undefined;
}) {
  const [organization, setOrganization] = useState("");
  const [baseUrl, setBaseUrl] = useState(kind === "glitchtip" ? "" : SENTRY_DEFAULT_BASE_URL);
  const [projects, setProjects] = useState("");
  return (
    <SettingsSection
      title={`New ${nameOf(kind)} integration`}
      description={kind === "glitchtip"
        ? "Name your GlitchTip server and organization. Then you connect it with an API token, and add its webhook URL to your GlitchTip alerts."
        : "Create it here first to get its webhook URL. Then you set it up in Sentry and come back with the token and client secret."}
    >
      <form
        className="grid gap-4 sm:grid-cols-2"
        onSubmit={(e) => { e.preventDefault(); onCreate({ projectId, kind, baseUrl, organization, projects: slugs(projects) }); }}
      >
        <Settings {...{ kind, organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy }} />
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
  const glitchtip = c.kind === "glitchtip";
  const name = nameOf(c.kind);
  const [organization, setOrganization] = useState(c.organization);
  const [baseUrl, setBaseUrl] = useState(c.baseUrl);
  const [projects, setProjects] = useState(c.projects.join(", "));
  const [token, setToken] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const webhookUrl = c.webhookPath ? `${window.location.origin}${c.webhookPath}` : "";
  const copy = () => void navigator.clipboard.writeText(webhookUrl).then(() => onFeedback("Webhook URL copied."));
  const entered = !!(token.trim() || (!glitchtip && clientSecret.trim()));

  const save = () => run(async () => {
    await trpc.sentry.save.mutate({
      projectId,
      id: c.id,
      baseUrl,
      organization,
      projects: slugs(projects),
      ...(token.trim() ? { token: token.trim() } : {}),
      ...(!glitchtip && clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
    });
    const connecting = !c.connected && entered;
    setToken("");
    setClientSecret("");
    await onSaved();
    return connecting
      ? glitchtip ? "Connected. Add the webhook URL below to your GlitchTip alerts." : "Connected. New Sentry issues will arrive here."
      : c.connected ? "Changes saved."
      : glitchtip ? "Changes saved. Add an API token to connect." : "Changes saved. Add the token and client secret to connect.";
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
  const strong = (text: string) => <strong className="font-medium text-ink">{text}</strong>;
  return (
    <>
      {!c.connected && (glitchtip ? (
        <SettingsSection title="Create a token in GlitchTip" description="Spectron reads and resolves this organization's issues with an API token.">
          <ol className="flex max-w-[64ch] list-decimal flex-col gap-2 pl-5 text-sm leading-relaxed text-ink-2">
            <li>In GlitchTip, open your profile → {strong("Auth Tokens")} and create a token.</li>
            <li>Give it {strong("project:read")}, {strong("event:read")} and {strong("event:write")}. Nothing else is needed.</li>
            <li>Paste the token below and connect. The webhook URL for your alerts appears then.</li>
          </ol>
        </SettingsSection>
      ) : (
        <SettingsSection
          title="Set it up in Sentry"
          description="Spectron connects through an internal integration in your Sentry organization."
        >
          <ol className="flex max-w-[64ch] list-decimal flex-col gap-2 pl-5 text-sm leading-relaxed text-ink-2">
            <li>In Sentry, open Settings → Developer Settings → Custom Integrations, then Create New Integration → {strong("Internal Integration")}.</li>
            <li className="flex flex-col gap-1.5">Paste this as its Webhook URL:{webhook}</li>
            <li>Under Permissions, set Issue &amp; Event to Read &amp; Write and Project to Read. Under Webhooks, tick {strong("issue")}. Save.</li>
            <li>The integration's page now shows a token under Tokens and a client secret under Credentials. Copy both into the form below.</li>
          </ol>
          <Note>Come back here with the token and client secret. Until then, Spectron rejects this integration's webhooks.</Note>
        </SettingsSection>
      ))}
      <SettingsSection
        title={c.connected ? "Connection" : glitchtip ? "API token" : "Token and client secret"}
        description={c.connected ? `${c.organization} · ${projectList(c)}` : glitchtip ? "From your GlitchTip profile." : "From the integration you created in Sentry."}
      >
        <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label={glitchtip ? "API token" : "Token"} hint={c.connected ? "Saved. Enter a new one to replace it." : undefined}>
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} disabled={busy} placeholder={c.connected ? "••••••••" : ""} autoComplete="off" />
          </Field>
          {!glitchtip && (
            <Field label="Client secret" hint={c.connected ? "Saved. Enter a new one to replace it." : undefined}>
              <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} disabled={busy} placeholder={c.connected ? "••••••••" : ""} autoComplete="off" />
            </Field>
          )}
          <Settings {...{ kind: c.kind, organization, setOrganization, baseUrl, setBaseUrl, projects, setProjects, busy }} fixed={c.linkedIssues > 0} />
          <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={busy}>{c.connected ? "Save changes" : entered ? "Connect" : "Save"}</Button>
            {c.connected ? (
              <Button variant="ghost" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>
            ) : c.linkedIssues === 0 ? (
              <Button variant="ghost" disabled={busy} onClick={() => void remove()}>Delete</Button>
            ) : null}
          </div>
        </form>
        <Feedback error={error} feedback={feedback} />
      </SettingsSection>
      {c.connected && webhookUrl && (glitchtip ? (
        <SettingsSection
          title="Alerts"
          description="GlitchTip sends issues to Spectron through alerts. An alert names each issue once, and Spectron imports the ones still unresolved."
        >
          {webhook}
          <ol className="flex max-w-[64ch] list-decimal flex-col gap-2 pl-5 text-sm leading-relaxed text-ink-2">
            <li>In GlitchTip, open Settings → Projects → a project → {strong("Project Alerts")}, and create an alert.</li>
            <li>For every new issue, alert on {strong("1 event in 1 minute")}. To bring in only frequent errors, raise the count. Pick environments, such as production, to leave the rest out.</li>
            <li>Add a recipient of type {strong("Generic webhook")} with the URL above.</li>
            <li>Repeat for each GlitchTip project that should send issues here.</li>
          </ol>
          <Note>
            {c.lastDeliveryAt ? `Last alert received ${when(c.lastDeliveryAt)}.` : "No alerts received yet."}{" "}
            {c.linkedIssues === 1 ? "1 issue comes from GlitchTip." : `${c.linkedIssues} issues come from GlitchTip.`}{" "}
            GlitchTip puts at most 3 issues in one alert unless its MAX_ISSUES_PER_ALERT setting is raised. The URL is secret: disconnecting replaces it.
          </Note>
        </SettingsSection>
      ) : (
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
      ))}
      {c.connected && (
        <SettingsSection
          title="Status sync"
          description={glitchtip
            ? "Resolving an issue in either place resolves it in the other. Done resolves it in GlitchTip, a cancelled state ignores it, and other states reopen it. Spectron checks GlitchTip every two minutes, and reopens the issue here if GlitchTip reopens it."
            : "Resolving an issue in either place resolves it in the other. Done resolves it in Sentry, a cancelled state archives it, and other states reopen it. If an error comes back, Sentry reopens the issue here."}
        >
          {glitchtip && (c.checkError
            ? <p className="text-sm text-bad">Checking GlitchTip failed: {c.checkError}</p>
            : <Note>{c.checkedAt ? `Last checked ${when(c.checkedAt)}.` : "Not checked yet."}</Note>)}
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
            <Note>
              {glitchtip
                ? "These stopped retrying. Saving a token above tries them again; so does moving an issue, or a new alert about one that wasn't imported."
                : "These stopped retrying. Saving a token and client secret above tries them again, and so does moving the issue."}
            </Note>
            </>
          ) : (
            <Note>
              {c.pending === 0
                ? `Every status change has reached ${name}.`
                : c.pending === 1 ? `1 status change is on its way to ${name}.` : `${c.pending} status changes are on their way to ${name}.`}
            </Note>
          )}
        </SettingsSection>
      )}
    </>
  );
}
