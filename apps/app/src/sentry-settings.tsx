import { useEffect, useRef, useState } from "react";
import { Feedback, Note, SettingsSection } from "@spectron/frontend";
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

export function SentrySettings({
  projectId,
  onBusyChange,
}: {
  projectId: string;
  onBusyChange: (busy: boolean) => void;
}) {
  const [connection, setConnection] = useState<SentryConnection | null>(null);
  const [loading, setLoading] = useState(true);
  const [organization, setOrganization] = useState("");
  const [baseUrl, setBaseUrl] = useState(SENTRY_DEFAULT_BASE_URL);
  const [projects, setProjects] = useState("");
  const [token, setToken] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  const lock = useRef(false);

  function show(saved: SentryConnection | null) {
    setConnection(saved);
    if (saved) {
      setOrganization(saved.organization);
      setBaseUrl(saved.baseUrl);
      setProjects(saved.projects.join(", "));
    }
  }
  const load = async () => show(await trpc.sentry.get.query({ projectId }));
  useEffect(() => {
    let active = true;
    trpc.sentry.get.query({ projectId })
      .then((saved) => active && show(saved))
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
  const save = () => run(async () => {
    await trpc.sentry.save.mutate({
      projectId,
      baseUrl,
      organization,
      projects: projects.split(/[\s,]+/).filter(Boolean),
      ...(token.trim() ? { token: token.trim() } : {}),
      ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}),
    });
    setToken("");
    setClientSecret("");
    const first = !connection?.connected;
    await load();
    return first ? "Connected. Now add the webhook URL below to your Sentry integration." : "Changes saved.";
  });
  const disconnect = () => run(async () => {
    await trpc.sentry.disconnect.mutate({ projectId });
    await load();
    return "Disconnected. Issues already created stay in the project.";
  });

  if (loading) return <p role="status" className="text-sm text-ink-3">Loading Sentry settings…</p>;
  const connected = !!connection?.connected;
  const webhookUrl = connection ? `${window.location.origin}${connection.webhookPath}` : "";
  return (
    <>
      <SettingsSection
        title="Sentry integration"
        description="Spectron connects through an internal integration in your Sentry organization."
      >
        <ol className="flex max-w-[64ch] list-decimal flex-col gap-1 pl-5 text-sm leading-relaxed text-ink-2">
          <li>In Sentry, open Settings → Developer Settings → Custom Integrations and create an <strong className="font-medium text-ink">internal integration</strong>.</li>
          <li>Under Permissions, set Issue &amp; Event to Read &amp; Write and Project to Read. Save it.</li>
          <li>Copy its token and client secret into the form below.</li>
          <li>After connecting, paste the webhook URL into the integration and turn on the <strong className="font-medium text-ink">issue</strong> webhook.</li>
        </ol>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => { e.preventDefault(); void save(); }}
        >
          <Field label="Organization slug" hint="acme in acme.sentry.io">
            <Input value={organization} onChange={(e) => setOrganization(e.target.value)} disabled={busy} required maxLength={64} autoComplete="off" />
          </Field>
          <Field label="Region">
            <Select value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} disabled={busy}>
              {regions.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
            </Select>
          </Field>
          <Field label="Token" hint={connected ? "Saved. Enter a new one to replace it." : undefined}>
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} disabled={busy} required={!connected} placeholder={connected ? "••••••••" : ""} autoComplete="off" />
          </Field>
          <Field label="Client secret" hint={connected ? "Saved. Enter a new one to replace it." : undefined}>
            <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} disabled={busy} required={!connected} placeholder={connected ? "••••••••" : ""} autoComplete="off" />
          </Field>
          <Field label="Sentry projects" hint="Project slugs, separated by commas. Leave empty for every project." className="sm:col-span-2">
            <Input value={projects} onChange={(e) => setProjects(e.target.value)} disabled={busy} placeholder="web, api" autoComplete="off" />
          </Field>
          <div className="flex items-center gap-2 sm:col-span-2">
            <Button type="submit" disabled={busy}>{connected ? "Save changes" : "Connect"}</Button>
            {connected && <Button variant="ghost" disabled={busy} onClick={() => void disconnect()}>Disconnect</Button>}
          </div>
        </form>
        <Feedback error={error} feedback={feedback} />
      </SettingsSection>
      {connected && connection && (
        <SettingsSection
          title="Webhook"
          description="Sentry sends new issues and status changes here. Requests are checked against the client secret."
        >
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 flex-1 truncate rounded-md bg-surface-2 px-2.5 py-1.5 text-sm text-ink">{webhookUrl}</code>
            <Button variant="secondary" icon="copy" onClick={() => void navigator.clipboard.writeText(webhookUrl).then(() => setFeedback("Webhook URL copied."))}>Copy</Button>
          </div>
          <Note>
            {connection.lastDeliveryAt ? `Last event received ${when(connection.lastDeliveryAt)}.` : "No events received yet."}{" "}
            {connection.linkedIssues === 1 ? "1 issue comes from Sentry." : `${connection.linkedIssues} issues come from Sentry.`}
          </Note>
        </SettingsSection>
      )}
      {connected && connection && (
        <SettingsSection
          title="Status sync"
          description="Resolving an issue in either place resolves it in the other. Done resolves it in Sentry, a cancelled state archives it, and other states reopen it. If an error comes back, Sentry reopens the issue here."
        >
          {connection.failed.length ? (
            <ul className="flex flex-col text-sm">
              {connection.failed.map((f) => (
                <li key={f.key} className="flex flex-col gap-0.5 py-2 [&+&]:hairline-t">
                  <span className="text-ink"><span className="font-medium">{f.key}</span> {f.title}</span>
                  <span className="text-bad">{f.error}</span>
                </li>
              ))}
            </ul>
          ) : (
            <Note>Every status change has reached Sentry.</Note>
          )}
        </SettingsSection>
      )}
    </>
  );
}
