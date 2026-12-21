import { Trans, useLingui } from "@lingui/react/macro";
import { ChatMarkdown } from "@rakazo/chat-ui/web-lazy";
import type {
  AgentSkill,
  AgentSkillCatalogEntry,
  AgentSkillRoleScope,
  MemoryDocument,
} from "@rakazo/contracts";
import { matchesSearchQuery } from "@rakazo/core";
import {
  Badge,
  Input,
  Button,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
} from "@rakazo/ui-web";
import { useEffect, useRef, useState } from "react";
import { readAgentSkillCatalog } from "../../shared/agent-skill-catalog";
import { downloadArtifactBytes } from "../../shared/artifact-open";
import { rpc } from "../../shared/rpc";
import { useKeyedPages } from "../recruiting/shared";
import { SkillAssignments } from "../routines/SkillAssignments";

const fieldClass = "mt-2 w-full font-mono text-[13px] leading-relaxed";

function rowClass(open: boolean): string {
  return `h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start ${open ? "bg-muted" : ""}`;
}

/**
 * Bot memory and the current user's skills in this space.
 * User-scoped memory shared across bots lives in the Memory settings overlay.
 */
export function KnowledgeSection({
  botId,
  onSkillsChange,
}: {
  botId: string;
  onSkillsChange: () => void;
}) {
  const { t } = useLingui();
  return (
    <section className="mt-6" data-testid="bot-knowledge">
      <Tabs defaultValue="memory">
        <TabsList aria-label={t`Knowledge`}>
          <TabsTrigger value="memory">
            <Trans>Memory</Trans>
          </TabsTrigger>
          <TabsTrigger value="skills">
            <Trans>Shared skills</Trans>
          </TabsTrigger>
        </TabsList>
        <TabsContent value="memory">
          <MemoryDocumentList
            key={botId}
            load={() => rpc.memory.list({ botId, scope: "bot" })}
            exportFilename="memory.md"
            testId="bot-knowledge-memory"
          />
        </TabsContent>
        <TabsContent value="skills">
          <AgentSkills onSkillsChange={onSkillsChange} />
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** Account memory belongs to the signed-in recruiter across their roles. */
export function SpaceMemorySection() {
  return (
    <div className="mt-6" data-testid="space-memory-documents">
      <p className="mb-2 px-2.5 text-sm text-muted-foreground">
        <Trans>Kruit can use these memories across all your roles.</Trans>
      </p>
      <MemoryDocumentList
        load={() => rpc.memory.list({ scope: "user" })}
        exportFilename="account-memory.md"
        testId="space-memory-list"
      />
    </div>
  );
}

/** One role's own memory: what its conversation's assistants saved for this role only. */
export function RoleMemorySection({ groupId, noteId }: { groupId: string; noteId: string | null }) {
  return (
    <MemoryDocumentList
      key={groupId}
      noteId={noteId}
      load={() => rpc.memory.list({ groupId })}
      exportFilename="role-memory.md"
      testId="role-memory-list"
      rendered
    />
  );
}

function MemoryDocumentList({
  load,
  noteId,
  exportFilename,
  testId,
  rendered = false,
}: {
  load: () => Promise<MemoryDocument[]>;
  noteId?: string | null;
  exportFilename: string;
  testId: string;
  /** Show each document formatted, with Edit opening its text in place. */
  rendered?: boolean;
}) {
  const { t } = useLingui();
  const [loading, setLoading] = useState(true);
  const [docs, setDocs] = useState<MemoryDocument[]>([]);
  const linkedNote = useRef<HTMLDivElement>(null);
  useEffect(() => {
    linkedNote.current?.focus();
  }, [noteId, loading]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [loadedRevision, setLoadedRevision] = useState(0);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const historyDoc = docs.find((doc) => doc.id === historyId);
  const history = useKeyedPages(
    historyDoc ? JSON.stringify(["memory-history", historyDoc.id, historyDoc.revision]) : null,
    async (offset: number | undefined) => {
      const rows = await rpc.memory.history({ documentId: historyDoc!.id, offset });
      return {
        rows,
        next: rows.length === 200 ? (offset ?? 0) + rows.length : undefined,
      };
    },
    (page) => page.next,
  );
  const previous = history.pages
    ?.flatMap((page) => page.rows)
    .filter((row) => row.revision !== historyDoc?.revision);
  const dirty = openId !== null && draft !== docs.find((doc) => doc.id === openId)?.content;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const current = ++generation.current;
    void loadRef
      .current()
      .then((list) => {
        if (current !== generation.current) return;
        setDocs(list);
        setLoading(false);
      })
      .catch(() => {
        if (current !== generation.current) return;
        setDocs([]);
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
    };
  }, [t]);

  function openDoc(doc: MemoryDocument) {
    if (historyId !== doc.id) setHistoryId(null);
    setOpenId(doc.id);
    setDraft(doc.content);
    setLoadedRevision(doc.revision);
    setError(null);
  }

  async function save(doc: MemoryDocument) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await rpc.memory.update({
        documentId: doc.id,
        content: draft,
        expectedRevision: loadedRevision,
      });
      setDocs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      setOpenId(null);
    } catch (error) {
      const conflict =
        error !== null && typeof error === "object" && "code" in error && error.code === "CONFLICT";
      setError(
        conflict ? t`Memory changed. Close and reopen it before saving again.` : t`Could not save`,
      );
      if (conflict) {
        // Keep the prepared draft and its revision until the user explicitly reopens.
        const fresh = await loadRef.current().catch(() => null);
        if (fresh) setDocs(fresh);
      }
    } finally {
      setBusy(false);
    }
  }

  async function exportMarkdown() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Re-fetch through the section's own loader so the file is current,
      // then sync the list so the export matches what is displayed.
      const fresh = await loadRef.current();
      generation.current += 1;
      setDocs(fresh);
      const markdown = fresh.map((doc) => `# ${doc.path}\n\n${doc.content}`).join("\n\n");
      downloadArtifactBytes(exportFilename, "text/markdown", new TextEncoder().encode(markdown));
    } catch {
      setError(t`Could not load`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div data-testid={testId}>
      {error ? (
        <div role="alert" className="px-2.5 pb-2 text-[13px] text-destructive">
          {error}
        </div>
      ) : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!loading && docs.length === 0 && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          <Trans>Nothing remembered yet</Trans>
        </div>
      ) : null}
      {docs.map((doc) => (
        <div
          key={doc.id}
          ref={doc.id === noteId ? linkedNote : undefined}
          tabIndex={doc.id === noteId ? -1 : undefined}
          role="group"
          aria-label={doc.path}
          className={doc.scope === "user" ? "border-b border-border py-1" : undefined}
        >
          {rendered ? (
            <div className="flex items-baseline justify-between gap-3 px-2.5 pt-2">
              <span className="min-w-0 truncate text-[12px] text-muted-foreground" dir="auto">
                {doc.path}
              </span>
              {openId === doc.id ? null : (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  disabled={busy}
                  aria-label={t`Edit ${doc.path}`}
                  onClick={() => openDoc(doc)}
                >
                  <Trans>Edit</Trans>
                </Button>
              )}
            </div>
          ) : (
            <div className="flex items-center">
              <Button
                variant="ghost"
                type="button"
                disabled={busy || (doc.scope === "user" && dirty)}
                onClick={() => (openId === doc.id ? setOpenId(null) : openDoc(doc))}
                className={`${rowClass(openId === doc.id)} min-w-0 flex-1`}
              >
                <span className="flex w-full items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                    {doc.path}
                  </span>
                  <span className="ms-auto shrink-0 text-[12px] text-muted-foreground">
                    <Trans>rev {doc.revision}</Trans>
                  </span>
                  {doc.scope === "user" && openId !== doc.id && <Trans>Edit</Trans>}
                </span>
              </Button>
              {doc.scope === "user" && doc.revision > 1 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-expanded={historyId === doc.id}
                  onClick={() => setHistoryId(historyId === doc.id ? null : doc.id)}
                >
                  <Trans>History</Trans>
                </Button>
              )}
            </div>
          )}
          {(rendered || doc.scope === "user") && openId !== doc.id ? (
            <div className="px-2.5 pb-3 text-sm break-words [&_p]:whitespace-pre-wrap" dir="auto">
              {doc.content.trim() ? (
                <ChatMarkdown>{doc.content}</ChatMarkdown>
              ) : (
                <span className="text-muted-foreground">
                  <Trans>Nothing remembered yet</Trans>
                </span>
              )}
            </div>
          ) : null}
          {openId === doc.id ? (
            <div className="px-2.5 pb-2">
              <Textarea
                aria-label={doc.path}
                disabled={busy}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                rows={Math.min(16, Math.max(4, draft.split("\n").length + 1))}
                className={fieldClass}
                dir="auto"
              />
              {doc.scope === "user" && !draft.trim() && doc.content.trim() && (
                <p role="status" className="mt-2 text-sm text-destructive">
                  <Trans>
                    Saving clears this memory for all your roles. Previous versions stay in history.
                  </Trans>
                </p>
              )}
              <div className="mt-2 flex gap-2">
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy || draft === doc.content}
                  onClick={() => save(doc)}
                  className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
                >
                  <Trans>Save</Trans>
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  disabled={busy}
                  onClick={() => setOpenId(null)}
                  className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
                >
                  <Trans>Cancel</Trans>
                </Button>
                {doc.scope === "user" && (
                  <Button
                    variant="ghost"
                    type="button"
                    disabled={busy || !draft}
                    className="ms-auto text-destructive"
                    onClick={() => setDraft("")}
                  >
                    <Trans>Clear</Trans>
                  </Button>
                )}
              </div>
            </div>
          ) : null}
          {historyId === doc.id && (
            <div className="mx-2.5 mb-3 space-y-2 border-s border-border ps-3 text-sm">
              {history.failed || history.moreFailed ? (
                <p role="alert">
                  <Trans>Could not load history</Trans>
                </p>
              ) : history.loading ? (
                <Skeleton className="h-6 w-full" />
              ) : !previous?.length ? (
                <p className="text-muted-foreground">
                  <Trans>No saved history</Trans>
                </p>
              ) : null}
              {previous?.map((row) => (
                <details key={row.id}>
                  <summary className="cursor-pointer text-muted-foreground">
                    <Trans>Revision {row.revision}</Trans> ·{" "}
                    <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time>
                  </summary>
                  <p className="mt-1 whitespace-pre-wrap break-words" dir="auto">
                    {row.content.trim() ? row.content : <Trans>Nothing remembered yet</Trans>}
                  </p>
                </details>
              ))}
              {history.hasMore && (
                <Button
                  variant="ghost"
                  type="button"
                  size="sm"
                  disabled={history.loadingMore}
                  onClick={() => history.loadMore()}
                >
                  <Trans>Load more</Trans>
                </Button>
              )}
            </div>
          )}
        </div>
      ))}
      {docs.length ? (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => exportMarkdown()}
          className="mt-2 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <Trans>Download as markdown</Trans>
        </Button>
      ) : null}
    </div>
  );
}

function SkillUnavailableBadge({ reason }: { reason?: string }) {
  if (!reason) return null;
  return (
    <Badge
      variant="secondary"
      title={reason}
      className="rounded-full px-1.5 py-0 text-[11px] font-normal text-warning"
    >
      <Trans>Unavailable</Trans>
    </Badge>
  );
}

function SkillSourceBadge({ source }: { source: AgentSkillCatalogEntry["source"] }) {
  return (
    <Badge
      variant="secondary"
      className="rounded-full px-1.5 py-0 text-[11px] font-normal text-muted-foreground"
    >
      {source === "user" ? <Trans>Personal</Trans> : source === "builtin" ? <Trans>Built-in</Trans> : <Trans>Plugin</Trans>}
    </Badge>
  );
}

const NEW_SKILL_TEMPLATE = `---
name: my-skill
description: What this skill does and when the agent should use it.
---

Steps the agent should follow.
`;

export function AgentSkills({
  onSkillsChange,
  personalOnly = false,
}: {
  onSkillsChange?: () => void;
  personalOnly?: boolean;
}) {
  const { t } = useLingui();
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [skills, setSkills] = useState<AgentSkillCatalogEntry[]>([]);
  const [open, setOpen] = useState<AgentSkill | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [scope, setScope] = useState<AgentSkillRoleScope>({ kind: "all" });
  const [enabled, setEnabled] = useState(true);
  const [historical, setHistorical] = useState<AgentSkill | null>(null);
  const generation = useRef(0);
  const selection = useRef(0);

  async function refresh() {
    const current = ++generation.current;
    const list = await readAgentSkillCatalog();
    if (current !== generation.current) return;
    setSkills(list);
  }

  useEffect(() => {
    const current = ++generation.current;
    void readAgentSkillCatalog()
      .then((list) => {
        if (current !== generation.current) return;
        setSkills(list);
        setLoading(false);
      })
      .catch(() => {
        if (current !== generation.current) return;
        setSkills([]);
        setLoading(false);
        setError(t`Could not load`);
      });
    return () => {
      generation.current += 1;
      selection.current += 1;
    };
  }, [t]);

  async function openSkill(entry: AgentSkillCatalogEntry) {
    if (busy) return;
    const current = ++selection.current;
    setCreating(false);
    setConfirmingDelete(false);
    setError(null);
    try {
      const skill = await rpc.agentSkills.get({ skillId: entry.id });
      // A slower response must not clobber a newer selection or a fresh draft.
      if (current !== selection.current) return;
      setOpen(skill);
      setDraft(skill.content);
      setEnabled(skill.enabled);
      setScope(skill.roleScope);
      setHistorical(null);
    } catch {
      if (current !== selection.current) return;
      setError(t`Could not load skill`);
    }
  }

  async function save() {
    if (busy || !draft.trim()) return;
    setBusy(true);
    setError(null);
    try {
      if (creating) {
        await rpc.agentSkills.create({ content: draft, roleScope: scope, enabled });
      } else if (open) {
        await rpc.agentSkills.update({
          skillId: open.id,
          expectedRevision: open.revision,
          ...(historical ? { restoreRevision: historical.revision } : { content: draft }),
          roleScope: scope,
          enabled,
        });
      }
      setOpen(null);
      setQuery("");
      setCreating(false);
      setConfirmingDelete(false);
      onSkillsChange?.();
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch (cause) {
      const conflict = Boolean(
        cause && typeof cause === "object" && "code" in cause && cause.code === "CONFLICT",
      );
      setError(
        conflict
          ? t`This skill changed. Reopen it to review the latest version.`
          : t`Could not save skill`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function remove(skill: AgentSkill) {
    if (busy) return;
    if (!confirmingDelete) {
      setConfirmingDelete(true);
      return;
    }
    const skillId = skill.id;
    setBusy(true);
    setError(null);
    try {
      await rpc.agentSkills.remove({ skillId, expectedRevision: skill.revision });
      if (open?.id === skillId) {
        setOpen(null);
        setConfirmingDelete(false);
      }
      onSkillsChange?.();
      try {
        await refresh();
      } catch {
        setError(t`Could not load`);
      }
    } catch (cause) {
      setError(
        cause && typeof cause === "object" && "code" in cause && cause.code === "CONFLICT"
          ? t`This skill changed. Reopen it to review the latest version.`
          : t`Could not delete skill`,
      );
    } finally {
      setBusy(false);
    }
  }

  async function chooseRevision(revision: number) {
    if (!open || busy) return;
    const current = ++selection.current;
    setError(null);
    if (revision === open.revision) {
      setHistorical(null);
      return;
    }
    setBusy(true);
    try {
      const old = await rpc.agentSkills.get({ skillId: open.id, revision });
      if (selection.current === current) setHistorical(old);
    } catch {
      if (selection.current === current) setError(t`Could not load skill`);
    } finally {
      if (selection.current === current) setBusy(false);
    }
  }
  const rows = skills.filter((skill) =>
    (!personalOnly || skill.source === "user") &&
    (!query.trim() || matchesSearchQuery(query, skill.name, skill.description)),
  );
  const savedScope = open?.roleScope;
  const dirty =
    creating ||
    Boolean(historical) ||
    draft !== open?.content ||
    enabled !== open?.enabled ||
    scope.kind !== savedScope?.kind ||
    (scope.kind === "selected" &&
      savedScope?.kind === "selected" &&
      (scope.roleIds.length !== savedScope.roleIds.length ||
        scope.roleIds.some((id) => !savedScope.roleIds.includes(id))));
  const editorOpen = creating || open;
  return (
    <div data-testid="bot-knowledge-skills">
      {error ? <div className="px-2.5 pb-2 text-[13px] text-destructive">{error}</div> : null}
      {loading ? <Skeleton className="h-10 w-full" /> : null}
      {!editorOpen && !loading && (
        <Input
          type="search"
          aria-label={t`Search skills`}
          placeholder={t`Search skills`}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="mb-2"
        />
      )}
      {!loading && rows.length === 0 && !editorOpen && !error ? (
        <div className="px-2.5 py-1 text-[13.5px] text-muted-foreground">
          {query.trim() ? <Trans>No matching skills</Trans> : <Trans>No skills yet</Trans>}
        </div>
      ) : null}
      {!editorOpen
        ? rows.map((entry) => (
            <Button
              variant="ghost"
              key={entry.id}
              type="button"
              disabled={busy}
              onClick={() => openSkill(entry)}
              className="block h-auto w-full justify-start whitespace-normal px-2.5 py-2.5 text-start"
            >
              <span className="flex w-full items-center justify-between gap-3">
                <span className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                  {entry.name}
                </span>
                <SkillSourceBadge source={entry.source} />
                {entry.enabled === false && (
                  <Badge variant="secondary">
                    <Trans>Disabled</Trans>
                  </Badge>
                )}
                <SkillUnavailableBadge reason={entry.unavailable} />
              </span>
              <span
                className="mt-0.5 block truncate text-[12.5px] text-muted-foreground"
                dir="auto"
              >
                {entry.description}
              </span>
            </Button>
          ))
        : null}
      {editorOpen ? (
        <div className="px-2.5 pb-2">
          {open ? (
            <div className="flex items-center gap-2 pb-1">
              <div className="min-w-0 truncate text-[14px] text-foreground" dir="auto">
                {open.name}
              </div>
              <SkillSourceBadge source={open.source} />
            </div>
          ) : null}
          {open && !open.readOnly && open.revision > 1 && (
            <label className="my-2 flex items-center gap-2 text-sm">
              <Trans>Version</Trans>
              <select
                className="rounded-md border bg-background px-2 py-1"
                disabled={busy}
                value={historical?.revision ?? open.revision}
                onChange={(event) => void chooseRevision(Number(event.target.value))}
              >
                {Array.from({ length: open.revision }, (_, i) => open.revision - i).map(
                  (revision) => (
                    <option key={revision} value={revision}>
                      {revision}
                    </option>
                  ),
                )}
              </select>
            </label>
          )}
          <Textarea
            aria-label="SKILL.md"
            disabled={busy}
            value={historical?.content ?? draft}
            onChange={(event) => setDraft(event.target.value)}
            rows={Math.min(20, Math.max(8, draft.split("\n").length + 1))}
            readOnly={Boolean(open?.readOnly || historical)}
            className="mt-2 w-full font-mono text-[13px] leading-relaxed"
            dir="auto"
          />
          {!open?.readOnly && (
            <SkillAssignments
              scope={scope}
              enabled={enabled}
              disabled={busy}
              onScope={setScope}
              onEnabled={setEnabled}
            />
          )}
          <div className="mt-2 flex items-center gap-2">
            {!open?.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={
                  busy ||
                  !draft.trim() ||
                  !dirty ||
                  (scope.kind === "selected" && !scope.roleIds.length)
                }
                onClick={() => save()}
                className="rounded-lg bg-muted px-3 py-1.5 text-[13px] text-foreground disabled:opacity-50"
              >
                {historical ? <Trans>Restore version</Trans> : <Trans>Save</Trans>}
              </Button>
            ) : null}
            <Button
              variant="ghost"
              type="button"
              disabled={busy}
              onClick={() => {
                selection.current += 1;
                setOpen(null);
                setCreating(false);
                setConfirmingDelete(false);
              }}
              className="rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground"
            >
              {open?.readOnly ? <Trans>Close</Trans> : <Trans>Cancel</Trans>}
            </Button>
            {open && !open.readOnly ? (
              <Button
                variant="ghost"
                type="button"
                disabled={busy}
                onClick={() => remove(open)}
                className={`ms-auto rounded-lg px-3 py-1.5 text-[13px] ${
                  confirmingDelete ? "bg-destructive/10 text-destructive" : "text-destructive"
                }`}
              >
                {confirmingDelete ? <Trans>Confirm delete</Trans> : <Trans>Delete</Trans>}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <Button
          variant="ghost"
          type="button"
          disabled={busy}
          onClick={() => {
            selection.current += 1;
            setOpen(null);
            setCreating(true);
            setConfirmingDelete(false);
            setDraft(NEW_SKILL_TEMPLATE);
            setHistorical(null);
            setEnabled(true);
            setScope({ kind: "all" });
            setError(null);
          }}
          className="mt-2 px-2.5 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <Trans>New skill</Trans>
        </Button>
      )}
    </div>
  );
}
