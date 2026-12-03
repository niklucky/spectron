import type { ExternalIdentitySummary, IssueSettings, ProjectMemberSummary } from "@spectron/shared";

const identitySource = { jira: "Jira", tracker: "Tracker" } as const;

/** A mapped member's name, otherwise the imported name and where it comes from. */
export function identityName(identity: ExternalIdentitySummary, members: ProjectMemberSummary[]) {
  if (identity.source === "sentry") return identity.displayName;
  if (identity.localUserId) return members.find((m) => m.id === identity.localUserId)?.name ?? identity.displayName;
  return `${identity.displayName} (${identitySource[identity.source]})`;
}

/**
 * Who an issue can be assigned to, or picked in a user field: the project's
 * members, then imported people who are not mapped to a member. `keep` adds an
 * identity that is already chosen even when it is mapped, so the current value
 * always has a row. Sentry is an author, never someone to assign.
 */
export function assignablePeople(settings: IssueSettings, members: ProjectMemberSummary[], keep: (string | null | undefined)[] = []) {
  const taken = new Set(members.map((m) => m.id));
  return [
    ...members.map((m) => ({ id: m.id, name: m.name })),
    ...(settings.externalIdentities ?? [])
      .filter((i) => i.source !== "sentry" && (keep.includes(i.id) || !(i.localUserId && taken.has(i.localUserId))))
      // A kept identity that is mapped would repeat its member's name; it goes by its own.
      .map((i) => ({ id: i.id, name: i.localUserId && taken.has(i.localUserId) ? `${i.displayName} (${identitySource[i.source as keyof typeof identitySource]})` : identityName(i, members) })),
  ];
}
