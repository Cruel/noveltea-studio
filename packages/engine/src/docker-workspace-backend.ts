import { request } from "node:http";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { createLocalWorkspaceBackend } from "./local-workspace-backend.js";
import type { WorkspaceBackendContext, WorkspaceBackendFactory, WorkspaceToolBackend } from "./workspace-backend.js";

export const FILE_TOOLS = ["read", "write", "edit", "move", "delete", "grep", "find", "ls"] as const;
export type FileTool = typeof FILE_TOOLS[number];
export type SandboxMode = "ro" | "rw";
export const READ_ONLY_FILE_TOOLS: readonly FileTool[] = ["read", "grep", "find", "ls"];
export interface SandboxIdentity { ownerId: string; threadId: string; mode: SandboxMode }
export interface SandboxTransport {
  acquire(identity: SandboxIdentity): Promise<string>;
  execute(identity: SandboxIdentity, lease: string, tool: FileTool, params: unknown): Promise<unknown>;
  renew(identity: SandboxIdentity, lease: string): Promise<void>;
  dispose(identity: SandboxIdentity, lease: string): Promise<void>;
}
export const SANDBOX_REQUEST_LIMIT = 8 * 1024 * 1024;
export const SANDBOX_RESPONSE_LIMIT = 4 * 1024 * 1024;

export class SandboxClient implements SandboxTransport {
  constructor(private readonly socket: string, private readonly tokenFile: string) {
    if (!isAbsolute(socket) || !isAbsolute(tokenFile)) throw new Error("Private sandbox socket and token file are required.");
  }
  private async call(path: string, payload: object): Promise<unknown> {
    const token = (await readFile(this.tokenFile, "utf8")).trim();
    if (token.length < 48) throw new Error("Sandbox token is missing or too short.");
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > SANDBOX_REQUEST_LIMIT) throw new Error("Sandbox request exceeds limit.");
    return new Promise((yes, no) => {
      const req = request({ socketPath: this.socket, path, method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        timeout: 65_000,
      }, res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if ((size += chunk.length) > SANDBOX_RESPONSE_LIMIT) res.destroy(new Error("Sandbox response exceeds limit."));
          else chunks.push(chunk);
        });
        res.on("error", no);
        res.on("end", () => {
          try {
            const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (res.statusCode !== 200) throw new Error(`Sandbox controller (HTTP ${res.statusCode}): ${value.error ?? "request failed"}`);
            yes(value);
          } catch (error) { no(error); }
        });
      });
      req.on("timeout", () => req.destroy(new Error("Sandbox request timed out.")));
      req.on("error", no);
      req.end(body);
    });
  }
  async acquire(identity: SandboxIdentity) {
    const response = await this.call("/acquire", identity) as { lease?: unknown };
    if (typeof response.lease !== "string") throw new Error("Invalid sandbox lease.");
    return response.lease;
  }
  execute(identity: SandboxIdentity, lease: string, tool: FileTool, params: unknown) {
    return this.call("/execute", { ...identity, lease, tool, params });
  }
  async renew(identity: SandboxIdentity, lease: string) {
    await this.call("/renew", { ...identity, lease });
  }
  async dispose(identity: SandboxIdentity, lease: string) {
    await this.call("/dispose", { ...identity, lease });
  }
  /** Trusted worker lifecycle boundary, never exposed as an agent tool. */
  async releaseThread(identity: Pick<SandboxIdentity, "ownerId" | "threadId">) {
    await this.call("/release-thread", identity);
  }
}

export async function createDockerWorkspaceBackend(context: WorkspaceBackendContext, transport: SandboxTransport): Promise<WorkspaceToolBackend> {
  // Only Git inspection and native CLI are dispatched to this trusted backend.
  const host = await createLocalWorkspaceBackend(context);
  const identity: SandboxIdentity = { ownerId: context.ownerId, threadId: context.threadId, mode: context.step === "author" ? "rw" : "ro" };
  // Read-only calls acquire lazily each time so idle reaping cannot invalidate a
  // planner or reviewer session. A writer owns exactly one step-scoped lease.
  const writerLease = identity.mode === "rw" ? await transport.acquire(identity) : undefined;
  let disposed = false;
  // A long model-thinking interval is not an orphaned writer. Renew only
  // while this worker owns the step; process death naturally stops renewal.
  let renewal: Promise<void> | undefined;
  const heartbeat = writerLease ? setInterval(() => {
    if (!disposed) renewal ??= transport.renew(identity, writerLease)
      .catch(() => { /* A subsequent tool or disposal must still verify the lease. */ })
      .finally(() => { renewal = undefined; });
  }, 60_000) : undefined;
  heartbeat?.unref();
  const call = async <T>(tool: FileTool, params: unknown): Promise<T> => {
    if (disposed) throw new Error("Workspace has been disposed.");
    if (identity.mode === "ro" && !READ_ONLY_FILE_TOOLS.includes(tool)) throw new Error("Read-only workspace.");
    const lease = writerLease ?? await transport.acquire(identity);
    return await transport.execute(identity, lease, tool, params) as T;
  };
  return {
    hasAttachedSources: false,
    installedSkills: context.installedSkills,
    async dispose() {
      disposed = true;
      if (heartbeat) clearInterval(heartbeat);
      await renewal;
      if (writerLease) await transport.dispose(identity, writerLease);
    },
    read: async params => {
      const skill = params.scope !== "attachedSources" && context.installedSkills.resolveAllowedReadPath(params.path);
      if (!skill) return call("read", params);
      const result = await call<Awaited<ReturnType<WorkspaceToolBackend["read"]>>>("read", {
        ...params, path: resolve("/opt/noveltea-skills", relative(context.installedSkills.skillsRoot, skill)),
      });
      return { ...result, path: skill };
    },
    write: params => call("write", params),
    edit: params => call("edit", params),
    move: params => call("move", params),
    delete: params => call("delete", params),
    grep: params => call("grep", params),
    find: (params = {}) => call("find", params),
    ls: (params = {}) => call("ls", params),
    gitStatus: () => host.gitStatus(),
    gitDiff: params => host.gitDiff(params),
    agentNovelteaNarrative: (params, options) => host.agentNovelteaNarrative(params, options),
    novelteaNarrative: (params, options) => host.novelteaNarrative(params, options),
  };
}

export function requiredSandboxFactory(env: NodeJS.ProcessEnv = process.env): WorkspaceBackendFactory | undefined {
  if (env.NT_REQUIRE_SANDBOX_TOOLS !== "1") return undefined;
  const transport = new SandboxClient(env.NT_SANDBOX_SOCKET ?? "", env.NT_SANDBOX_TOKEN_FILE ?? "");
  return context => createDockerWorkspaceBackend(context, transport);
}
