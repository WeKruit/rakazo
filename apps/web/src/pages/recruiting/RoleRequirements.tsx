import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { EditRecruitingRequirementsInput, RecruitingCriterion } from "@rakazo/contracts";
import { recruitingCriterionText } from "@rakazo/contracts";
import { Badge, Button, Input, Textarea } from "@rakazo/ui-web";
import { ArrowDown, ArrowUp, Pencil, Plus, X } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../lib/rpc";
import { useUnsavedChangesWarning } from "../../lib/unsaved-changes";
import { CriteriaExpression } from "./CriteriaEditor";

type Edit = Omit<EditRecruitingRequirementsInput, "threadId" | "roleId" | "expectedRevision">;

/**
 * The role's must-haves or nice-to-haves, edited in place: add, reword, move to the other list or
 * remove. Every edit saves through the same role update the role agent uses, so the page and the
 * chat change one record.
 */
export function RoleRequirements({
  threadId,
  roleId,
  revision,
  criteria,
  priority,
  onSaved,
}: {
  threadId: string;
  roleId: string;
  revision: number;
  criteria: readonly RecruitingCriterion[];
  priority: "hard" | "preferred";
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [adding, setAdding] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const items = criteria.filter((criterion) => criterion.priority === priority);
  const edited = items.find((criterion) => criterion.id === editing);
  const editedText = edited ? recruitingCriterionText(edited.expression) : undefined;
  useUnsavedChangesWarning(
    Boolean(adding.trim()) || (editing !== null && draft.trim() !== (editedText ?? "").trim()),
  );
  const other = priority === "hard" ? "preferred" : "hard";

  async function save(edit: Edit) {
    setSaving(true);
    setError(null);
    try {
      await rpc.recruiting.editRequirements({
        threadId,
        roleId,
        expectedRevision: revision,
        ...edit,
      });
      setEditing(null);
      setAdding("");
      onSaved();
    } catch (err) {
      const changed = err instanceof ORPCError && err.code === "CONFLICT";
      setError(
        changed
          ? t`This role changed meanwhile. Your text is kept: save again.`
          : t`Could not save. Try again.`,
      );
      if (changed) onSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2" data-testid={`role-requirements-${priority}`}>
      {items.length ? (
        <ol className="space-y-1">
          {items.map((criterion, index) => {
            const text = recruitingCriterionText(criterion.expression);
            const rewordable =
              criterion.expression.kind === "atom" && !criterion.expression.employmentRule;
            return (
              <li
                key={criterion.id}
                className="group -mx-2 flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted/60"
              >
                <span className="w-4 shrink-0 pt-px text-end text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                {editing === criterion.id ? (
                  <form
                    className="min-w-0 flex-1 space-y-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (draft.trim())
                        void save({
                          change: [{ criterionId: criterion.id, statement: draft.trim() }],
                        });
                    }}
                  >
                    <Textarea
                      aria-label={t`Requirement`}
                      className="min-h-16"
                      value={draft}
                      autoFocus
                      disabled={saving}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape") setEditing(null);
                        if (event.key === "Enter" && !event.shiftKey) {
                          event.preventDefault();
                          event.currentTarget.form?.requestSubmit();
                        }
                      }}
                    />
                    <div className="flex gap-2">
                      <Button type="submit" size="sm" disabled={saving || !draft.trim()}>
                        <Trans>Save</Trans>
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={saving}
                        onClick={() => setEditing(null)}
                      >
                        <Trans>Cancel</Trans>
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="min-w-0 flex-1 break-words">
                      <CriteriaExpression expression={criterion.expression} />
                      {criterion.confirmationRequired ? (
                        <Badge variant="outline" className="mt-1">
                          <Trans>Counts only once confirmed</Trans>
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 gap-0.5 opacity-60 group-focus-within:opacity-100 group-hover:opacity-100">
                      {rewordable ? (
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t`Edit ${text}`}
                          disabled={saving}
                          onClick={() => {
                            setDraft(text);
                            setEditing(criterion.id);
                            setError(null);
                          }}
                        >
                          <Pencil aria-hidden />
                        </Button>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={
                          other === "hard"
                            ? t`Make must-have: ${text}`
                            : t`Make nice-to-have: ${text}`
                        }
                        title={other === "hard" ? t`Make must-have` : t`Make nice-to-have`}
                        disabled={saving}
                        onClick={() =>
                          void save({ change: [{ criterionId: criterion.id, priority: other }] })
                        }
                      >
                        {other === "hard" ? <ArrowUp aria-hidden /> : <ArrowDown aria-hidden />}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t`Remove ${text}`}
                        title={t`Remove`}
                        disabled={saving}
                        onClick={() => void save({ remove: [criterion.id] })}
                      >
                        <X aria-hidden />
                      </Button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="text-muted-foreground">
          {priority === "hard" ? (
            <Trans>None yet. Every person must meet each must-have.</Trans>
          ) : (
            <Trans>None yet.</Trans>
          )}
        </p>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (adding.trim()) void save({ add: [{ statement: adding.trim(), priority }] });
        }}
      >
        <Plus size={15} aria-hidden className="shrink-0 text-muted-foreground" />
        <Input
          className="h-8 flex-1"
          aria-label={priority === "hard" ? t`Add a must-have` : t`Add a nice-to-have`}
          placeholder={priority === "hard" ? t`Add a must-have` : t`Add a nice-to-have`}
          value={adding}
          disabled={saving}
          onChange={(event) => setAdding(event.target.value)}
        />
        {adding.trim() ? (
          <Button type="submit" size="sm" variant="outline" disabled={saving}>
            <Trans>Add</Trans>
          </Button>
        ) : null}
      </form>
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
