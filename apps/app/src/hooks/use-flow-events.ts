import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import type { FlowChange, FlowMessage, SubscribeToFlow } from "@spectron/shared";

// Changes that move list fields (activity time, snooze wake) reload the list.
const listKinds = new Set<FlowChange["kind"]>(["issue", "handoffs"]);

export function useFlowEvents(refreshIssues: () => Promise<boolean>, refreshProjects: () => Promise<boolean>) {
  const listeners = useRef(new Set<(message: FlowMessage) => void>());
  const subscribe = useCallback<SubscribeToFlow>(listener => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);
  const refreshProjectList = useEffectEvent(refreshProjects);
  const refresh = useEffectEvent(refreshIssues);
  useEffect(() => {
    let stopped = false;
    let socket: WebSocket;
    let retry: number | undefined;
    let delay = 500;
    let refreshing = false;
    let snapshotRetry: number | undefined;
    let snapshotDelay = 1000;
    let needsSnapshot = false;
    const issues = new Map<string, FlowChange>();
    const deliver = (message: FlowMessage) => {
      for (const listener of listeners.current) listener(message);
    };
    async function updateIssues() {
      if (refreshing || snapshotRetry !== undefined) return;
      refreshing = true;
      try {
        while (!stopped && (needsSnapshot || issues.size)) {
          const message: FlowMessage = needsSnapshot ? { type: "ready" } : { type: "changes", changes: [...issues.values()] };
          needsSnapshot = false;
          issues.clear();
          // Deliver the detail invalidation together with the fresh list watermark.
          const projectsLoaded = message.type !== "ready" || await refreshProjectList();
          const issuesLoaded = await refresh();
          if (stopped) return;
          if (!projectsLoaded || !issuesLoaded) {
            if (message.type === "ready") needsSnapshot = true;
            else for (const change of message.changes) issues.set(`${change.kind}:${change.issueId}`, change);
            snapshotRetry = window.setTimeout(() => {
              snapshotRetry = undefined;
              void updateIssues();
            }, snapshotDelay);
            snapshotDelay = Math.min(30000, snapshotDelay * 2);
            return;
          }
          snapshotDelay = 1000;
          if (message.type === "ready") deliver(message);
          else {
            const changes = message.changes.filter(change => change.kind === "issue");
            if (changes.length) deliver({ type: "changes", changes });
          }
        }
      } finally {
        refreshing = false;
      }
    }
    function connect() {
      const url = new URL("/api/flow/events", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      socket = new WebSocket(url);
      let newlyConnected = true;
      socket.onmessage = event => {
        const message: FlowMessage = JSON.parse(event.data);
        if (message.type === "ready") {
          if (newlyConnected) {
            newlyConnected = false;
            window.clearTimeout(snapshotRetry);
            snapshotRetry = undefined;
            snapshotDelay = 1000;
          }
          delay = 500;
          needsSnapshot = true;
        } else {
          // Handoff cards update at once; the list reload only refreshes the snooze watermark.
          const detail = message.changes.filter(change => change.kind !== "issue");
          if (detail.length) deliver({ type: "changes", changes: detail });
          for (const change of message.changes) {
            if (listKinds.has(change.kind)) issues.set(`${change.kind}:${change.issueId}`, change);
          }
        }
        void updateIssues();
      };
      socket.onclose = () => {
        if (stopped) return;
        retry = window.setTimeout(connect, delay + Math.random() * delay / 4);
        delay = Math.min(30000, delay * 2);
      };
    }
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(retry);
      window.clearTimeout(snapshotRetry);
      socket.onmessage = null;
      socket.close();
    };
  }, []);
  return subscribe;
}
