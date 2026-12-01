import { useEffect, useState } from "react";
import type { InvitationPreview } from "@spectron/shared";
import { InvitationScreen } from "@spectron/frontend/components/feature/auth";
import { trpc } from "./lib/trpc";
import { authClient } from "./lib/auth-client";

export function InvitationPage({
  token,
  email,
}: {
  token: string;
  email: string;
}) {
  const [invitation, setInvitation] = useState<InvitationPreview | null>(null);
  const [failure, setFailure] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    if (!/^[a-f0-9]{64}$/.test(token)) {
      setFailure("This invitation link is invalid.");
      setLoading(false);
      return;
    }
    trpc.invitations.preview
      .mutate({ token })
      .then((result) => {
        if (active) setInvitation(result);
      })
      .catch((cause) => {
        if (active) setFailure(cause.message || "Couldn’t load this invitation.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [token]);
  return (
    <InvitationScreen
      email={email}
      invitation={invitation}
      loading={loading}
      failure={failure}
      onAccept={async () => {
        const result = await trpc.invitations.accept.mutate({ token });
        window.location.replace(`/#project/${result.projectId}`);
      }}
      onSwitchAccount={async () => {
        const result = await authClient.signOut();
        if (result.error) throw new Error("Couldn’t sign out. Please try again.");
        window.location.replace(`/login#invite/${token}`);
      }}
    />
  );
}
