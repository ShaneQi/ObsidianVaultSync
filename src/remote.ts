// Client for the Worker's /sync API (ObsidianVaultMCP src/sync.js), sent
// through Cloudflare Access with a service token.
import type { DeleteResult, MoveResult, PutResult, Remote, RemoteEntry } from "./types.ts";

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: ArrayBuffer;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: ArrayBuffer;
}
export type Http = (req: HttpRequest) => Promise<HttpResponse>;

export interface RemoteSettings {
  /** https://obsidian-vault-mcp.example.com */
  serverUrl: string;
  clientId: string;
  clientSecret: string;
}

export class RemoteError extends Error {}

export interface ReindexBatch {
  indexed: number;
  removed: number;
  pending: number;
  done: boolean;
}

const header = (h: Record<string, string>, name: string) => {
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : undefined;
};
const unquote = (etag: string | undefined) => etag?.replace(/^W\//, "").replace(/^"(.*)"$/, "$1") ?? null;
const decode = (b: ArrayBuffer) => new TextDecoder().decode(b);
const toBuffer = (d: Uint8Array) => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;

export class WorkerRemote implements Remote {
  private http: Http;
  private settings: RemoteSettings;

  constructor(http: Http, settings: RemoteSettings) {
    this.http = http;
    this.settings = settings;
  }

  private async send(method: string, path: string, headers: Record<string, string> = {}, body?: Uint8Array): Promise<HttpResponse> {
    const base = this.settings.serverUrl.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(base)) throw new RemoteError("Set the server URL in the plugin settings.");
    const res = await this.http({
      url: `${base}${path}`,
      method,
      headers: {
        "CF-Access-Client-Id": this.settings.clientId.trim(),
        "CF-Access-Client-Secret": this.settings.clientSecret.trim(),
        ...headers,
      },
      body: body && toBuffer(body),
    });
    const type = header(res.headers, "content-type") ?? "";
    // Access answers a bad or missing token with its login page or a 403.
    if (type.startsWith("text/html") || res.status === 401) {
      throw new RemoteError("Cloudflare Access refused the request: check the service token in the plugin settings, and that the Access application has a Service Auth policy for it.");
    }
    if (res.status === 403) throw new RemoteError(`The server refused sync: ${decode(res.body).trim()}`);
    if (res.status >= 500) throw new RemoteError(`Server error ${res.status}: ${decode(res.body).trim().slice(0, 200)}`);
    return res;
  }

  private json(res: HttpResponse) {
    try {
      return JSON.parse(decode(res.body));
    } catch {
      throw new RemoteError(`Unexpected answer from the server (status ${res.status})`);
    }
  }

  private fail(res: HttpResponse, what: string): never {
    const body = this.json(res);
    throw new RemoteError(`${what} failed (${res.status}): ${body?.error ?? "unknown error"}`);
  }

  /** One batch (up to 200 files) of the server's search index rebuild. */
  async reindexBatch(): Promise<ReindexBatch> {
    const res = await this.send("POST", "/sync/reindex");
    if (res.status === 404) throw new RemoteError("This server can't rebuild the search index yet: update the obsidian-vault-sync Worker.");
    if (res.status !== 200) this.fail(res, "Rebuilding the search index");
    const b = this.json(res);
    return { indexed: b.indexed ?? 0, removed: b.removed ?? 0, pending: b.pending ?? 0, done: b.done === true };
  }

  /** Repeats reindexBatch until the server says it is done; returns files updated. */
  async reindex(onProgress: (pending: number) => void = () => {}, maxBatches = 1000): Promise<number> {
    let updated = 0;
    for (let i = 0; i < maxBatches; i++) {
      const b = await this.reindexBatch();
      updated += b.indexed + b.removed;
      if (b.done) return updated;
      onProgress(b.pending);
    }
    throw new RemoteError("The search index rebuild didn't finish; run it again to continue.");
  }

  async manifest(): Promise<RemoteEntry[]> {
    const res = await this.send("GET", "/sync/manifest");
    if (res.status !== 200) this.fail(res, "Listing the server");
    const body = this.json(res);
    if (!Array.isArray(body?.files)) throw new RemoteError("Unexpected manifest from the server");
    return body.files;
  }

  async get(path: string) {
    const res = await this.send("GET", `/sync/file?path=${encodeURIComponent(path)}`);
    if (res.status === 404) return null;
    if (res.status !== 200) this.fail(res, `Downloading ${path}`);
    const etag = unquote(header(res.headers, "etag"));
    if (!etag) throw new RemoteError(`The server sent ${path} without an ETag`);
    return { data: new Uint8Array(res.body), etag };
  }

  async put(path: string, data: Uint8Array, ifMatch: string | null, mtime: number): Promise<PutResult> {
    const cond: Record<string, string> = ifMatch ? { "If-Match": `"${ifMatch}"` } : { "If-None-Match": "*" };
    const res = await this.send(
      "PUT",
      `/sync/file?path=${encodeURIComponent(path)}`,
      { ...cond, "Content-Type": "application/octet-stream", "X-Mtime": String(mtime / 1000) },
      data,
    );
    if (res.status === 412) return { ok: false, etag: this.json(res).etag ?? null };
    if (res.status !== 200 && res.status !== 201) this.fail(res, `Uploading ${path}`);
    const body = this.json(res);
    return { ok: true, etag: body.etag, size: body.size };
  }

  async delete(path: string, ifMatch: string): Promise<DeleteResult> {
    const res = await this.send("DELETE", `/sync/file?path=${encodeURIComponent(path)}`, { "If-Match": `"${ifMatch}"` });
    if (res.status === 412) return { ok: false, etag: this.json(res).etag ?? null };
    if (res.status !== 200) this.fail(res, `Deleting ${path}`);
    return { ok: true };
  }

  async move(from: string, to: string, ifMatch: string, mtime: number): Promise<MoveResult> {
    const res = await this.send(
      "POST",
      "/sync/move",
      { "If-Match": `"${ifMatch}"`, "Content-Type": "application/json", "X-Mtime": String(mtime / 1000) },
      new TextEncoder().encode(JSON.stringify({ from, to })),
    );
    if (res.status === 200) return { ok: true, etag: this.json(res).etag };
    // 404: a Worker without the route. Otherwise `from` changed (412), `to` is
    // taken (409) or the server won't have the name (400), and nothing moved.
    return { ok: false, unsupported: res.status === 404 };
  }
}
