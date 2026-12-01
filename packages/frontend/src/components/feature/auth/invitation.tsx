import { useState } from "react";
import { Button } from "../../ui/button";
import { Icon } from "../../ui/icon";
import { BrandLogo } from "../../ui/brand-logo";

export type InvitationDetails = {
  projectName: string;
  logo: string | null;
  status: "pending" | "accepted";
};

/*
 * Where an invitation email lands. Same quiet column as sign-in and consent:
 * the project's mark, who is joining, one action, and a way out.
 */
export function InvitationScreen({
  email,
  invitation,
  loading = false,
  failure = "",
  onAccept,
  onSwitchAccount,
}: {
  email: string;
  invitation: InvitationDetails | null;
  loading?: boolean;
  /** Why the invitation couldn't be loaded. */
  failure?: string;
  onAccept: () => Promise<void>;
  onSwitchAccount: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<"accept" | "switch" | null>(null);
  const [error, setError] = useState("");
  const run = async (kind: "accept" | "switch", action: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Something went wrong. Please try again.");
      setBusy(null);
    }
  };
  const accepted = invitation?.status === "accepted";
  const title = loading
    ? "Loading invitation…"
    : invitation
      ? `Join ${invitation.projectName}`
      : "Invitation unavailable";
  const lead = invitation
    ? accepted
      ? "You’re already a member of this project."
      : "You’ve been invited to collaborate on this project."
    : "";
  // The latest action's error wins over why the invitation didn't load.
  const message = error || failure;
  return (
    <main className="relative h-dvh overflow-y-auto bg-bg text-ink">
      <div
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(80%_55%_at_50%_-10%,color-mix(in_srgb,var(--sp-accent)_13%,transparent),transparent_62%)]"
        aria-hidden
      />
      <div className="relative flex min-h-full flex-col items-center justify-center px-6 py-16">
        <section
          className="flex w-[360px] max-w-full flex-col items-center"
          aria-labelledby="invitation-title"
        >
          {/* Only the preview is busy, so action alerts below are announced at once. */}
          <div className="flex w-full flex-col items-center" aria-busy={loading || undefined}>
            {invitation?.logo ? (
              <img
                src={invitation.logo}
                alt=""
                className="size-20 rounded-2xl bg-surface object-contain shadow-pop"
              />
            ) : invitation ? (
              <span
                className="grid size-20 place-items-center rounded-2xl bg-ink text-3xl font-semibold text-surface shadow-pop"
                aria-hidden
              >
                {invitation.projectName.trim().slice(0, 1).toUpperCase()}
              </span>
            ) : (
              <BrandLogo className={loading ? "size-20 animate-pulse" : "size-20"} />
            )}
            <h1
              id="invitation-title"
              className="mt-6 max-w-full text-center text-xl font-semibold tracking-[-0.015em] [overflow-wrap:anywhere]"
            >
              {title}
            </h1>
            {lead && <p className="mt-2 text-center text-sm text-ink-2">{lead}</p>}
          </div>
          {!loading && (
            <p className="mt-6 flex w-full items-center gap-2.5 rounded-xl bg-surface-2 px-3.5 py-3 text-sm">
              <Icon name="user" size={15} className="shrink-0 text-ink-3" />
              <span className="text-ink-3">Signed in as</span>
              <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{email}</span>
            </p>
          )}
          {message && (
            <p
              className="mt-3 flex w-full items-start gap-2 rounded-xl bg-bad-soft px-3.5 py-2.5 text-left text-sm text-bad"
              role="alert"
            >
              <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
              {message}
            </p>
          )}
          {invitation && (
            <Button
              variant="primary"
              size="md"
              className="mt-8 h-11 w-full rounded-xl text-base font-medium"
              disabled={!!busy}
              onClick={() => void run("accept", onAccept)}
            >
              {busy === "accept"
                ? accepted
                  ? "Opening…"
                  : "Joining…"
                : accepted
                  ? "Open project"
                  : "Accept invitation"}
            </Button>
          )}
          {/* Always reachable and never swapped out: while loading, after a
              failed preview, and during a pending action. */}
          <p className="mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-center text-sm text-ink-3">
            <button
              type="button"
              className="text-ink-3 transition-colors hover:text-ink disabled:opacity-45"
              disabled={!!busy}
              onClick={() => void run("switch", onSwitchAccount)}
            >
              {busy === "switch" ? "Signing out…" : "Use another account"}
            </button>
            <a href="/" className="text-ink-3 no-underline transition-colors hover:text-ink">
              Back to workspace
            </a>
          </p>
        </section>
      </div>
    </main>
  );
}
