export function trackerUserId(user?: {
  uid?: string | number;
  id?: string;
}): string {
  const id = String(user?.uid ?? user?.id ?? "");
  return id === "undefined" || id === "null" ? "" : id;
}
/**
 * Yandex Tracker API v3 client
 * Docs: https://yandex.ru/support/tracker/ru/api-ref/access
 */

const BASE_URL = "https://api.tracker.yandex.net/v3";
const nextPageLink = (headers: Headers) => headers.get("Link")?.match(/<([^>]+)>\s*;\s*rel="?next"?(?=[\s;,]|$)/i)?.[1];
const trackerFieldId = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/;

export interface YTIssue {
  id: string;
  key: string;
  version: number;
  summary: string;
  description?: string;
  type?: { id: string; key: string; display: string };
  priority?: { id: string; key: string; display: string };
  status?: { id: string; key: string; display: string };
  assignee?: {
    id: string;
    uid: number;
    login: string;
    email?: string;
    display: string;
  };
  createdBy?: {
    id: string;
    uid: number;
    login: string;
    email?: string;
    display: string;
  };
  queue?: { id: string; key: string; display: string };
  tags?: string[];
  components?: Array<{ id: string; display: string }>;
  sprint?: Array<{ id: string; display: string }>;
  estimation?: string | null;
  spent?: string; // ISO 8601 duration
  storyPoints?: number;
  deadline?: string | { date: string; deadlineType?: "date" | "quarter" } | null;
  start?: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  // custom fields are additional properties
  [key: string]: unknown;
}

export interface YTIssueUpdate {
  summary?: string;
  description?: string;
  type?: { id?: string; key?: string };
  priority?: { id?: string; key?: string } | null;
  assignee?: { id?: string; login?: string } | null;
  tags?: string[];
  estimation?: string | null;
  deadline?: string | null;
  start?: string | null;
  storyPoints?: number;
  [key: string]: unknown;
}

export interface YTIssueCreate {
  unique?: string;
  [key: string]: unknown;
  queue: string;
  summary: string;
  description?: string;
  type?: { id?: string; key?: string };
  priority?: { id?: string; key?: string };
  assignee?: { id?: string; login?: string };
  tags?: string[];
  estimation?: string;
  deadline?: string;
  start?: string;
}

export interface YTTransition {
  id: string;
  display: string;
  to: { id: string; key: string; display: string };
}

export interface YTStatus {
  id: string;
  key: string;
  display: string;
  type?: string;
}

interface YTPriority {
  id: string;
  key: string;
  name: string;
}

export interface YTField {
  id: string;
  key?: string;
  name: string;
  display: string;
  schema?: { type: string; required?: boolean; readonly?: boolean };
}

export interface YTQueue {
  id: string;
  key: string;
  name: string;
  description?: string;
}

export interface YTWorklog {
  id: string | number;
  issue?: { id: string; key: string };
  start: string;
  duration: string;
  comment?: string;
  createdBy?: {
    id: string;
    uid?: number;
    login?: string;
    email?: string;
    display: string;
  };
  createdAt: string;
  updatedAt?: string;
}

export interface YTComment {
  id: string;
  text: string;
  createdBy: {
    id: string;
    uid?: number;
    login?: string;
    email?: string;
    display: string;
  };
  updatedBy?: { id: string; display: string };
  createdAt: string;
  updatedAt: string;
}

export interface YTSearchResult {
  issues: YTIssue[];
  total: number;
  page: number;
  perPage: number;
}

export class YandexTrackerClient {
  constructor(
    private readonly token: string,
    private readonly orgId?: string, // Yandex 360 org ID (X-Org-ID)
    private readonly cloudOrgId?: string, // Yandex Cloud org ID (X-Cloud-Org-Id)
  ) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `OAuth ${this.token}`,
      "Content-Type": "application/json",
    };
    if (this.orgId) headers["X-Org-ID"] = this.orgId;
    if (this.cloudOrgId) headers["X-Cloud-Org-Id"] = this.cloudOrgId;
    return headers;
  }

  private async fetchResponse(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
  ) {
    const url = new URL(`${BASE_URL}${path}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        url.searchParams.set(k, v);
      }
    }

    try {
      return await fetch(url.toString(), {
        method,
        signal: AbortSignal.timeout(30000),
        headers: this.headers(),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new YTApiError(
        503,
        "Tracker could not be reached or the request timed out. Retry the import; completed issues will be reused.",
        path,
      );
    }
  }

  private async requestResponse(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
  ) {
    const res = await this.fetchResponse(method, path, body, params);
    if (res.ok) return res;

    if (res.status === 400 || res.status === 422) {
      const payload = await res.json().catch(() => undefined) as { errors?: unknown } | undefined;
      const errors = payload?.errors;
      // Tracker's error text can echo submitted values. Expose field identifiers only.
      const fields = errors && typeof errors === "object" && !Array.isArray(errors)
        ? Object.keys(errors).filter((field) => trackerFieldId.test(field) && !field.includes(this.token))
        : [];
      throw new YTApiError(
        res.status,
        fields.length
          ? `Tracker rejected ${fields.join(", ")}. Check the field values and mappings.`
          : "Tracker rejected the request data without identifying a field.",
        path,
      );
    }

    await res.body?.cancel();
    throw new YTApiError(res.status, "Tracker request failed. Check credentials, permissions and mappings.", path);
  }

  private async request<T>(method: string, path: string, body?: unknown, params?: Record<string, string>): Promise<T> {
    const response = await this.requestResponse(method, path, body, params);
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  }

  // ── Issues ──────────────────────────────────────────────────────────────────

  async getQueueIssuesPage(queue: string, cursor?: string, perPage = 10) {
    const path = "/issues/_search";
    const response = await this.requestResponse("POST", path, { queue }, {
      perPage: String(perPage), ...(cursor && { id: cursor }),
    });
    const nextLink = nextPageLink(response.headers);
    // Use only the cursor. Every request goes to the same Tracker endpoint.
    const nextCursor = nextLink ? new URL(nextLink, BASE_URL).searchParams.get("id") : null;
    if (nextLink && (!nextCursor || nextCursor === cursor))
      throw new YTApiError(502, "Tracker returned an invalid continuation for the queue.", path);
    return { issues: await response.json() as YTIssue[], nextCursor };
  }

  async getUpdatedIssueRefs(queue: string, updatedAfter: Date, shouldStop: () => Promise<boolean>) {
    const path = "/issues/_search";
    const body = { filter: { queue, updatedAt: { from: updatedAfter.toISOString() } } };
    const refs = new Map<string, { externalId: string; externalKey: string }>();
    const scrollTokens = new Map<string, string>();
    let scrollId: string | null = null;
    try {
      do {
        if (await shouldStop()) return null;
        const response = await this.requestResponse("POST", path, body, {
          fields: "id,key",
          ...(scrollId ? { scrollId } : { scrollType: "unsorted", perScroll: "1000" }),
        });
        const link = nextPageLink(response.headers);
        const nextId = response.headers.get("X-Scroll-Id") ?? (link ? new URL(link, BASE_URL).searchParams.get("scrollId") : null);
        if ((link && !nextId) || (nextId && nextId === scrollId))
          throw new YTApiError(502, "Tracker returned an invalid continuation for the search.", path);
        scrollId = nextId;
        const token = response.headers.get("X-Scroll-Token");
        if (scrollId && token) scrollTokens.set(scrollId, token);
        for (const { id, key } of await response.json() as Pick<YTIssue, "id" | "key">[]) {
          refs.set(id, { externalId: id, externalKey: key });
        }
      } while (scrollId);
      return [...refs.values()];
    } finally {
      if (scrollId && scrollTokens.size) {
        const cleared = await this.requestResponse("POST", "/system/search/scroll/_clear", Object.fromEntries(scrollTokens)).catch(() => null);
        await cleared?.body?.cancel().catch(() => {});
      }
    }
  }

  async getIssuesPaginated(options: {
    queue: string;
    updatedAfter?: Date | undefined;
    page?: number;
    perPage?: number;
  }) {
    const page = options.page ?? 1,
      perPage = options.perPage ?? 50;
    const issues = await this.request<YTIssue[]>(
      "POST",
      "/issues/_search",
      {
        filter: {
          queue: options.queue,
          ...(options.updatedAfter
            ? { updatedAt: { from: options.updatedAfter.toISOString() } }
            : {}),
        },
        order: ["+key"],
      },
      { page: String(page), perPage: String(perPage) },
    );
    return { issues, hasMore: issues.length === perPage };
  }

  async getIssue(key: string): Promise<YTIssue> {
    return this.request<YTIssue>("GET", `/issues/${encodeURIComponent(key)}`);
  }

  async findByUnique(unique: string): Promise<YTIssue | undefined> {
    // Same recovery endpoint used by Yandex's official Python client.
    try {
      return await this.request<YTIssue>(
        "POST",
        "/issues/_findByUnique",
        undefined,
        { unique },
      );
    } catch (error) {
      if (error instanceof YTApiError && error.status === 404) return undefined;
      throw error;
    }
  }
  async createIssue(data: YTIssueCreate): Promise<YTIssue> {
    return this.request<YTIssue>("POST", "/issues/", data);
  }

  async updateIssue(
    key: string,
    data: YTIssueUpdate,
    version?: number,
  ): Promise<YTIssue> {
    return this.request<YTIssue>(
      "PATCH",
      `/issues/${encodeURIComponent(key)}`,
      data,
      version === undefined ? undefined : { version: String(version) },
    );
  }

  // ── Transitions (for status changes) ────────────────────────────────────────

  async getTransitions(key: string): Promise<YTTransition[]> {
    return this.request<YTTransition[]>(
      "GET",
      `/issues/${encodeURIComponent(key)}/transitions`,
    );
  }

  async executeTransition(
    key: string,
    transitionId: string,
    comment?: string,
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (comment) body.comment = comment;
    return this.request<void>(
      "POST",
      `/issues/${encodeURIComponent(key)}/transitions/${encodeURIComponent(transitionId)}/_execute`,
      body,
    );
  }

  // ── Worklogs ─────────────────────────────────────────────────────────────────

  async getWorklogs(key: string): Promise<YTWorklog[]> {
    const path = `/issues/${encodeURIComponent(key)}/worklog`;
    const perPage = 100;
    const worklogs: YTWorklog[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.request<YTWorklog[]>("GET", path, undefined, {
        perPage: String(perPage), ...(after && { id: after }),
      });
      if (!Array.isArray(page)) throw new YTApiError(502, "Tracker returned an invalid worklog list.", path);
      for (const log of page) {
        const id = String(log?.id);
        if (!/^\d+$/.test(id) || (typeof log.id === "number" && !Number.isSafeInteger(log.id)) ||
            (after !== undefined && BigInt(id) <= BigInt(after)))
          throw new YTApiError(502, "Tracker worklog pagination did not advance.", path);
        after = id;
      }
      worklogs.push(...page);
      if (page.length < perPage) return worklogs;
    }
  }

  async addWorklog(
    key: string,
    entry: { start: Date; durationMinutes: number; comment?: string },
  ): Promise<YTWorklog> {
    const duration = `PT${Math.round(entry.durationMinutes * 60)}S`;
    return this.request<YTWorklog>(
      "POST",
      `/issues/${encodeURIComponent(key)}/worklog`,
      {
        start: entry.start.toISOString(),
        duration,
        ...(entry.comment && { comment: entry.comment }),
      },
    );
  }

  async deleteWorklog(key: string, id: string): Promise<void> {
    await this.request<void>("DELETE", `/issues/${encodeURIComponent(key)}/worklog/${encodeURIComponent(id)}`);
  }

  getAttachments(key: string) {
    return this.request<{ id: string; name: string; size: number; createdAt?: string }[]>(
      "GET", `/issues/${encodeURIComponent(key)}/attachments`);
  }
  async downloadAttachment(key: string, id: string, name: string) {
    const path = `/issues/${encodeURIComponent(key)}/attachments/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
    const response = await fetch(BASE_URL + path, {
      headers: this.headers(), signal: AbortSignal.timeout(30000), redirect: "error",
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new YTApiError(response.status, "Could not download Tracker attachment.", path);
    }
    return response.body;
  }

  async getComments(key: string): Promise<YTComment[]> {
    const result: YTComment[] = [];
    let after = "";
    for (;;) {
      const page = await this.request<YTComment[]>(
        "GET",
        `/issues/${encodeURIComponent(key)}/comments`,
        undefined,
        { perPage: "100", ...(after ? { id: after } : {}) },
      );
      result.push(...page);
      if (page.length < 100) return result;
      const next = String(page[page.length - 1]!.id);
      if (next === after)
        throw new Error("Tracker comment pagination did not advance.");
      after = next;
    }
  }
  createComment(key: string, text: string) {
    return this.request<YTComment>(
      "POST",
      `/issues/${encodeURIComponent(key)}/comments`,
      { text, markupType: "md" },
    );
  }
  updateComment(key: string, id: string, text: string) {
    return this.request<YTComment>(
      "PATCH",
      `/issues/${encodeURIComponent(key)}/comments/${encodeURIComponent(id)}`,
      { text, markupType: "md" },
    );
  }
  async getUsers(): Promise<Array<{ id: string; display: string }>> {
    const result: Array<{ id: string; display: string }> = [];
    for (let page = 1; ; page++) {
      const users = await this.request<
        Array<{ uid?: string | number; id?: string; display: string }>
      >("GET", "/users", undefined, { page: String(page), perPage: "100" });
      for (const user of users) {
        const id = trackerUserId(user);
        if (!id || id === "undefined" || id === "null")
          throw new Error("Tracker returned a user without an identifier.");
        if (!result.some((existing) => existing.id === id))
          result.push({ id, display: user.display });
      }
      if (users.length < 100) return result;
    }
  }
  getFields(): Promise<YTField[]> {
    return this.request("GET", "/fields");
  }

  // ── Queue ────────────────────────────────────────────────────────────────────

  async getQueues(): Promise<YTQueue[]> {
    return this.request<YTQueue[]>("GET", "/queues");
  }

  async getQueue(queueKey: string): Promise<YTQueue> {
    return this.request<YTQueue>(
      "GET",
      `/queues/${encodeURIComponent(queueKey)}`,
    );
  }

  async getQueueStatuses(queueKey: string): Promise<YTStatus[]> {
    return this.request<YTStatus[]>(
      "GET",
      `/queues/${encodeURIComponent(queueKey)}/statuses`,
    );
  }

  async getQueueFields(queueKey: string): Promise<YTField[]> {
    return this.request<YTField[]>(
      "GET",
      `/queues/${encodeURIComponent(queueKey)}/localFields`,
    );
  }

  // ── Global statuses ──────────────────────────────────────────────────────────

  async getStatuses(): Promise<YTStatus[]> {
    return this.request<YTStatus[]>("GET", "/statuses");
  }

  // ── Priorities ───────────────────────────────────────────────────────────────

  async getPriorities(): Promise<YTPriority[]> {
    const priorities = await this.request<Array<Omit<YTPriority, "id"> & { id: string | number }>>("GET", "/priorities");
    return priorities.map((priority) => ({ ...priority, id: String(priority.id) }));
  }

  async acceptsIssuePriority(queue: string, priorityId: string): Promise<boolean | null> {
    const path = "/issues/";
    try {
      // Tracker reports priority errors alongside invalid references. The title
      // also exceeds Tracker's 32,766-character limit independently of those references.
      const response = await this.fetchResponse("POST", path, {
        queue,
        summary: "Spectron priority validation".padEnd(32767, "."),
        type: -1,
        assignee: { id: "-1" },
        priority: { id: priorityId },
        unique: `spectron:priority-validation:${queue}`,
      }, { notify: "false" });
      if (response.status === 422) {
        const body = await response.json().catch(() => null) as { errors?: Record<string, unknown> } | null;
        const errors = body?.errors;
        if (typeof errors?.type === "string" && typeof errors.assignee === "string")
          return !Object.hasOwn(errors, "priority");
      } else {
        await response.body?.cancel();
        if (response.ok) throw new Error("Tracker unexpectedly accepted an invalid priority validation request.");
      }
    } catch (error) {
      if (!(error instanceof YTApiError)) throw error;
    }
    // Read-only tokens and responses without field-level validation have no export evidence.
    return null;
  }

  async getQueuePriorities(queue: string): Promise<Array<YTPriority & { available: boolean | null }>> {
    const priorities = await this.getPriorities();
    const checked: Array<YTPriority & { available: boolean | null }> = [];
    for (const priority of priorities) {
      const available = await this.acceptsIssuePriority(queue, priority.id);
      if (available === null)
        return [...checked, ...priorities.slice(checked.length).map((value) => ({ ...value, available: null }))];
      checked.push({ ...priority, available });
    }
    return checked;
  }

  // ── Issue types ──────────────────────────────────────────────────────────────

  async getIssueTypes() {
    const types = await this.request<{ id: number | string; key: string; name: string }[]>("GET", "/issuetypes");
    return types.map(({ id, key, name }) => ({ id: String(id), key, name }));
  }

  // ── Test connection ──────────────────────────────────────────────────────────

  async testConnection(
    queueKey: string,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      await this.getQueue(queueKey);
      return { success: true };
    } catch (err) {
      if (err instanceof YTApiError) {
        if (err.status === 401)
          return { success: false, message: "Invalid OAuth token" };
        if (err.status === 403)
          return {
            success: false,
            message: "Access denied — check token permissions",
          };
        if (err.status === 404)
          return {
            success: false,
            message: `Queue "${encodeURIComponent(queueKey)}" not found`,
          };
        return { success: false, message: err.message };
      }
      return { success: false, message: String(err) };
    }
  }
}

export class YTApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly path: string,
  ) {
    super(`YT API ${status} ${path}: ${message}`);
    this.name = "YTApiError";
  }
}

// Convert minutes to ISO 8601 duration used by YT (e.g. 90 → "PT1H30M")
export function minutesToIsoDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0 && m > 0) return `PT${h}H${m}M`;
  if (h > 0) return `PT${h}H`;
  return `PT${m}M`;
}
