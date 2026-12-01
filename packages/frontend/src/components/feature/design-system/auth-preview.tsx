import { AuthScreen, InvitationScreen, type AuthMode } from "../auth";

const modes: AuthMode[] = [
  "login",
  "register",
  "forgot-password",
  "reset-password",
];
const sampleLogo = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#2f6bff"/><path d="M40 18 62 60H18z" fill="#fff"/></svg>',
)}`;
const wait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `#design/auth/<mode>` renders an auth screen with fake handlers, so the
 * states can be checked while logged in. Add `?invalid` for the stale reset
 * link state, or `?password` to start login on the password step.
 * `#design/auth/invite` shows the invitation landing; add `?logo`,
 * `?accepted`, `?long`, `?loading` or `?invalid`.
 */
export function AuthPreview({ hash }: { hash: string }) {
  const [path, query = ""] = hash.replace(/^#design\/auth\/?/, "").split("?");
  const mode = modes.find((m) => m === path) ?? "login";
  const params = new URLSearchParams(query);
  if (path === "invite")
    return (
      <InvitationScreen
        key={hash}
        email="alex@example.com"
        loading={params.has("loading")}
        failure={params.has("invalid") ? "This invitation is no longer valid." : ""}
        invitation={
          params.has("loading") || params.has("invalid")
            ? null
            : {
                projectName: params.has("long") ? "NorthAmericaInfrastructureObservabilityPlatform" : "Atlas",
                logo: params.has("logo") ? sampleLogo : null,
                status: params.has("accepted") ? "accepted" : "pending",
              }
        }
        onAccept={async () => {
          await wait(600);
          throw new Error("You no longer have access to this project.");
        }}
        onSwitchAccount={async () => {
          await wait(600);
          throw new Error("Couldn’t sign out. Please try again.");
        }}
      />
    );
  return (
    <AuthScreen
      key={hash}
      mode={mode}
      onSubmit={async () => {
        await wait(600);
        if (mode === "login") throw new Error("Invalid email or password");
      }}
      onMagicLink={params.has("password") ? undefined : () => wait(600)}
      invalidReset={params.has("invalid")}
      notice={params.has("stale") ? "That login link has expired or was already used. Request a new one." : ""}
    />
  );
}
