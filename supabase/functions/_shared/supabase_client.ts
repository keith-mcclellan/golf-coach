// Pure Web Standard per-request Supabase PostgREST + Storage client.
// Strictly uses SUPABASE_ANON_KEY + user Bearer JWT so Postgres & Storage RLS
// enforce tenant isolation natively. Zero elevated keys are ever used.

export interface SupabaseClientConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  userJwt: string;
  userId: string;
  fetchImpl?: typeof fetch;
}

export class SupabaseHttpError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string) {
    super(`Supabase request failed (${status}): ${body}`);
    this.name = "SupabaseHttpError";
    this.status = status;
    this.body = body;
  }
}

export class UserSupabaseClient {
  private readonly baseUrl: string;
  private readonly anonKey: string;
  private readonly userJwt: string;
  readonly userId: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: SupabaseClientConfig) {
    this.baseUrl = config.supabaseUrl.replace(/\/+$/, "");
    this.anonKey = config.supabaseAnonKey;
    this.userJwt = config.userJwt;
    this.userId = config.userId;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.anonKey,
      authorization: `Bearer ${this.userJwt}`,
      accept: "application/json",
      ...extra,
    };
  }

  private buildRestUrl(table: string, query?: Record<string, string>): string {
    const url = new URL(`${this.baseUrl}/rest/v1/${encodeURIComponent(table)}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, v);
      }
    }
    return url.toString();
  }

  async select<T = Record<string, unknown>>(
    table: string,
    query?: Record<string, string>,
  ): Promise<T[]> {
    const res = await this.fetchImpl(this.buildRestUrl(table, query), {
      method: "GET",
      headers: this.buildHeaders(),
      redirect: "error",
    });
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    const data = await res.json();
    return Array.isArray(data) ? (data as T[]) : [];
  }

  async selectAll<T = Record<string, unknown>>(
    table: string,
    query: Record<string, string> = {},
    maxRows = 5000,
    pageSize = 1000,
  ): Promise<T[]> {
    const safeCap = Math.max(1, Math.min(Math.floor(maxRows), 10_000));
    const safePage = Math.max(1, Math.min(Math.floor(pageSize), 1000));
    const all: T[] = [];
    let offset = 0;

    while (all.length < safeCap) {
      const remaining = safeCap - all.length;
      const take = Math.min(safePage, remaining);
      const batch = await this.select<T>(table, {
        ...query,
        limit: String(take),
        offset: String(offset),
      });
      all.push(...batch);
      if (batch.length < take) break;
      offset += batch.length;
    }
    return all;
  }

  async insert<T = Record<string, unknown>>(
    table: string,
    rows: Record<string, unknown> | Array<Record<string, unknown>>,
    options: { upsert?: boolean; onConflict?: string } = {},
  ): Promise<T[]> {
    const query: Record<string, string> = {};
    if (options.onConflict) {
      query.on_conflict = options.onConflict;
    }
    const prefer = options.upsert
      ? "resolution=merge-duplicates,return=representation"
      : "return=representation";

    const res = await this.fetchImpl(this.buildRestUrl(table, query), {
      method: "POST",
      headers: this.buildHeaders({
        "content-type": "application/json",
        prefer,
      }),
      body: JSON.stringify(rows),
      redirect: "error",
    });
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    const text = await res.text();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as T[]) : [parsed as T];
  }

  async update<T = Record<string, unknown>>(
    table: string,
    patch: Record<string, unknown>,
    query: Record<string, string>,
  ): Promise<T[]> {
    const res = await this.fetchImpl(this.buildRestUrl(table, query), {
      method: "PATCH",
      headers: this.buildHeaders({
        "content-type": "application/json",
        prefer: "return=representation",
      }),
      body: JSON.stringify(patch),
      redirect: "error",
    });
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    const text = await res.text();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as T[]) : [parsed as T];
  }

  async rpc<T = unknown>(
    fnName: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/rest/v1/rpc/${encodeURIComponent(fnName)}`,
      {
        method: "POST",
        headers: this.buildHeaders({ "content-type": "application/json" }),
        body: JSON.stringify(args),
        redirect: "error",
      },
    );
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    return (await res.json()) as T;
  }

  async uploadStorageObject(
    bucket: string,
    objectPath: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<{ path: string }> {
    const cleanPath = objectPath.replace(/^\/+/, "");
    if (!cleanPath.startsWith(`${this.userId}/`)) {
      throw new Error("Storage upload path must be strictly scoped under {auth.uid()}/");
    }
    const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.fetchImpl(
      `${this.baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodedPath}`,
      {
        method: "POST",
        headers: this.buildHeaders({
          "content-type": contentType,
          "x-upsert": "false",
        }),
        body: bytes as BodyInit,
        redirect: "error",
      },
    );
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    return { path: cleanPath };
  }

  async createSignedStorageUrl(
    bucket: string,
    objectPath: string,
    expiresInSec = 900,
  ): Promise<string> {
    const cappedExpiry = Math.min(Math.max(Math.floor(expiresInSec), 60), 900);
    const cleanPath = objectPath.replace(/^\/+/, "");
    const encodedPath = cleanPath.split("/").map(encodeURIComponent).join("/");
    const res = await this.fetchImpl(
      `${this.baseUrl}/storage/v1/object/sign/${encodeURIComponent(bucket)}/${encodedPath}`,
      {
        method: "POST",
        headers: this.buildHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ expiresIn: cappedExpiry }),
        redirect: "error",
      },
    );
    if (!res.ok) {
      throw new SupabaseHttpError(res.status, await res.text());
    }
    const data = (await res.json()) as { signedURL?: string };
    if (!data?.signedURL) {
      throw new Error("Supabase Storage did not return a signedURL");
    }
    return data.signedURL.startsWith("http")
      ? data.signedURL
      : `${this.baseUrl}/storage/v1${data.signedURL}`;
  }
}

export async function pingSupabaseKeepalive(
  supabaseUrl: string,
  supabaseAnonKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const baseUrl = supabaseUrl.replace(/\/+$/, "");
  const res = await fetchImpl(`${baseUrl}/rest/v1/rpc/keepalive_ping`, {
    method: "POST",
    headers: {
      apikey: supabaseAnonKey,
      authorization: `Bearer ${supabaseAnonKey}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: "{}",
    redirect: "error",
  });
  if (!res.ok) return false;
  const val = await res.json();
  return val === 1;
}
