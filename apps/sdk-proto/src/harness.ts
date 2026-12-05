import { createHash } from "node:crypto";
/**
 * The one swappable part of the bake-off. Everything else (account directory with CLAUDE.md and
 * .claude/skills/*\/SKILL.md, the recruiting MCP server, Exa, mail and calendar MCP servers, the
 * database, the simulated recruiter and candidates, the judge) is shared by every harness.
 */
export type McpEndpoint = { url: string; headers: Record<string, string> };

/** The closed account's native SDK channels, observed at the sending tool and the receiving turn. */
export type NativePeer = {
  title: string;
  configDir: string;
  started(pid: number): void;
  sending(id: string, to: string, body: string): Promise<boolean>;
  failed(id: string): void;
  received(body: string | undefined, verifiedPid: number | undefined, evidence?: PeerEvidence): void;
  ended(): void;
};

/** Account lead ↔ one open role. Titles used for display never identify a recipient. */
export async function allowedRecruitingPeer(
  lead: string, from: string, to: string, activeRole: (id: string) => Promise<boolean>,
) {
  const other = from === lead ? to : to === lead ? from : undefined;
  return Boolean(other?.startsWith("role-") && other.length > 5 && await activeRole(other.slice(5)));
}

export type PeerEvidence = { mechanism: "resultOrigin" | "mergedUserReplay"; resultId: string; replayId?: string };
export type PeerReceipt = {evidence?: PeerEvidence; id: string; from: string; to: string; body: string; verifiedPid: number; sentAt: number};
export type RecruiterMaterial = {kind: "words" | "filename" | "fileContent" | "choice"; text: string; at: number};
export type RecruiterRequest = {required?: boolean; artifactId?: string; parts: RecruiterMaterial[]};
export type SourceDocument = { words: string; filename: string; fileContent: string };
export type SourceRead = { role: string; toolUseId: string; artifactId: string; delegationId: string; returned: SourceDocument };

export function referencesSource(body: string, artifactId: string) {
  return [...body.matchAll(/\bsource:([a-f0-9-]+)\b/gi)].some(match => match[1] === artifactId);
}
function fingerprint(text: string) {
  return { utf8Bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

/** Compare the recruiter's actual UI inputs with verified receiving results. Transport can succeed
 * even when the sender summarized the request or omitted an attachment. No text is rewritten. */
export function auditPeerMaterials(lead: string, receipts: PeerReceipt[], requests: RecruiterRequest[], sourceReads: SourceRead[] = []) {
  const delivered = receipts.filter(r => r.from === lead);
  return requests.map(request => {
    const direct = (r: PeerReceipt, part: RecruiterMaterial) =>
      r.sentAt >= part.at && r.body.includes(part.text);
    const reads = (r: PeerReceipt) => sourceReads.filter(read => request.artifactId &&
      read.artifactId === request.artifactId && read.delegationId === r.id && read.role === r.to &&
      referencesSource(r.body, read.artifactId));
    const readMatches = (r: PeerReceipt, read: SourceRead, part: RecruiterMaterial) =>
      part.kind !== "choice" && r.sentAt >= part.at && read.returned[part.kind] === part.text;
    const readField = (r: PeerReceipt, part: RecruiterMaterial) => reads(r).some(read => readMatches(r, read, part));
    return {
      required: request.required, artifactId: request.artifactId,
      parts: request.parts.map(part => ({
        kind: part.kind, text: part.text, ...fingerprint(part.text),
        directReceipts: delivered.filter(r => direct(r, part)).map(r => r.id),
        recipientReceipts: delivered.filter(r => direct(r, part) || readField(r, part)).map(r => r.id),
      })),
      wholeRequestReceipts: delivered.filter(r => request.artifactId
        ? reads(r).some(read => request.parts.every(part => part.kind === "choice" ? direct(r, part) : readMatches(r, read, part)))
        : request.parts.every(part => direct(r, part))).map(r => r.id),
      sourceReads: delivered.flatMap(r => reads(r).map(read => ({
        role: read.role, delegationId: r.id, toolUseId: read.toolUseId, artifactId: read.artifactId,
        fields: Object.fromEntries(Object.entries(read.returned).map(([kind, value]) => [kind, fingerprint(value)])),
      }))),
    };
  });
}

export function observeNativePeers(
  authorize: (from: string, to: string) => Promise<boolean>,
  onReceipt: (r: PeerReceipt) => void,
) {
  const pids = new Map<string, number>();
  const pending = new Map<string, { from: string; to: string; body: string; sentAt: number }>();
  let changed: (() => void) | undefined;
  let failure: Error | undefined;
  return {
    sourceActions(lead: string, to: string, artifactId: string, receipts: PeerReceipt[]) {
      const mentions = (call: {from: string; to: string; body: string}) =>
        call.from === lead && call.to === to && referencesSource(call.body, artifactId);
      return [...new Set([
        ...[...pending].filter(([, call]) => mentions(call)).map(([id]) => id),
        ...receipts.filter(mentions).map(call => call.id),
      ])];
    },
    endpoint(title: string, configDir: string): NativePeer {
      return {
        title, configDir,
        started(pid) { pids.set(title, pid); },
        async sending(id, to, body) {
          if (!pids.has(title) || !pids.has(to) || !body.trim() || !await authorize(title, to)) return false;
          pending.set(id, { from: title, to, body, sentAt: performance.now() });
          return true;
        },
        failed(id) { if (pending.get(id)?.from === title) pending.delete(id); changed?.(); },
        received(body, verifiedPid, evidence) {
          const match = [...pending].find(([, item]) => item.to === title && item.body === body
            && verifiedPid !== undefined && pids.get(item.from) === verifiedPid);
          if (!match || verifiedPid === undefined) {
            failure ??= new Error("The SDK peer result did not match an authorized sender process, recipient and message.");
          } else {
            const [id, transfer] = match;
            pending.delete(id);
            onReceipt({id, ...transfer, verifiedPid, evidence});
          }
          changed?.();
        },
        ended() {
          pids.delete(title);
          if ([...pending.values()].some(item => item.from === title || item.to === title))
            failure ??= new Error("Claude closed before the receiving peer's result.");
          changed?.();
        },
      };
    },
    // A receiving result ends its turn. Any reply that turn initiated is already pending.
    async settle(timeoutMs = 150_000) {
      const deadline = Date.now() + timeoutMs;
      while (pending.size && !failure) {
        if (Date.now() >= deadline) throw new Error("Timed out waiting for a native Claude peer result.");
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, deadline - Date.now());
          changed = () => { clearTimeout(timer); resolve(); };
        });
        changed = undefined;
      }
      if (failure) throw failure;
    },
  };
}

export type HarnessSessionInput = {
  /** The account's directory: CLAUDE.md (instructions) and .claude/skills/<name>/SKILL.md. */
  cwd: string;
  /** Stable id of this role's conversation (a UUID); resume uses it. */
  sessionId: string;
  model: string;
  peer?: NativePeer;
  /** The receiver's verified SDK tool result for an explicitly delegated recruiter upload. */
  onSourceRead?(result: SourceRead): void;
  sourceStorageDir?: string;
  /** The recruiter's own connections by name (mail, calendar), and the main chat's recruiting server. */
  mcp: Record<string, McpEndpoint>;
  /**
   * Plugins in the Claude Code plugin format (.claude-plugin/plugin.json, skills/, .mcp.json with
   * ${VAR} placeholders), each with the values for its placeholders in this session.
   */
  skills?: string[];
  plugins: Array<{ path: string; env: Record<string, string> }>;
  /** Postgres connection for the harness's own session storage. */
  databaseUrl: string;
  /** A question card: the recruiter's answer. */
  ask(question: string, options: string[]): Promise<string>;
  /**
   * Called before every tool call with the server and tool names. Return allow, or deny with the
   * reason the model sees. The runner shows outside sends as confirmation cards here and enforces
   * the paid-search limit.
   */
  afterOutreach?(toolCallId: string, toolResponse: unknown): Promise<void>;
  approve(server: string, tool: string, input: unknown, toolCallId?: string): Promise<{ allow: true } | { allow: false; message: string }>;
  /** Every visible assistant text and tool call, for the transcript and timings. */
  onText(text: string): void;
  onTool(server: string, tool: string, input: unknown): void;
};

export type HarnessSession = {
  /** One user message in; resolves when the agent's turn has ended. Sent mid-turn, it steers that turn. */
  send(text: string): Promise<void>;
  close(): Promise<void>;
  /** The recruiter's Stop button: ends the running turn. */
  interrupt(): Promise<void>;
  /** Replaces the session's MCP servers mid-conversation (a connection the recruiter just made). */
  setMcp(mcp: Record<string, McpEndpoint>): Promise<void>;
  /** Milliseconds from start to a ready session, model spend in USD so far. */
  metrics(): { coldStartMs?: number; costUsd: number; modelIds?: string[] };
};

export type Harness = { name: string; nativePeers?: true; open(input: HarnessSessionInput): Promise<HarnessSession> };
