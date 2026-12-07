import type { ReactNode } from "react";
import { cn } from "../../ui/cn";

/**
 * Three columns: sidebar, issue list, conversation. The issue drawer lives
 * inside the conversation column, so the grid never changes shape for it.
 *
 * On a phone it is one column at a time: the sidebar gives way to the bottom
 * bar (`MobileNav`, the last child), which sits in a row of its own.
 */
export function WorkspaceLayout({
  collapsed,
  mobileChat,
  children,
}: {
  collapsed: boolean;
  mobileChat: boolean;
  children: ReactNode;
}) {
  return (
    <div
      data-collapsed={collapsed || undefined}
      data-mobile-chat={mobileChat || undefined}
      className={cn(
        "workspace group/ws grid h-dvh bg-bg text-ink [&>*]:min-h-0 [&>*]:overflow-hidden",
        collapsed
          ? "grid-cols-[64px_320px_minmax(0,1fr)] max-[1180px]:grid-cols-[64px_300px_minmax(0,1fr)]"
          : "grid-cols-[236px_340px_minmax(0,1fr)] max-[1380px]:grid-cols-[224px_316px_minmax(0,1fr)] max-[1180px]:grid-cols-[64px_300px_minmax(0,1fr)]",
        "max-[700px]:grid-cols-1 max-[700px]:grid-rows-[minmax(0,1fr)_auto] max-[700px]:bg-surface",
        // The page runs edge to edge (viewport-fit=cover): keep clear of the notch and the home
        // indicator on a phone, and of the notch beside a phone held sideways. Zero everywhere else.
        "pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]",
        "max-[700px]:pt-[env(safe-area-inset-top)] max-[700px]:pb-[env(safe-area-inset-bottom)]",
        mobileChat ? "max-[700px]:[&>.task-panel]:hidden" : "max-[700px]:[&>.chat-column]:hidden",
      )}
    >
      {children}
    </div>
  );
}
