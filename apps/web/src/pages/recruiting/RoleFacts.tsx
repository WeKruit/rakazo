import { Trans, useLingui } from "@lingui/react/macro";
import { ORPCError } from "@orpc/client";
import type { RecruitingBriefDraft } from "@rakazo/contracts";
import { Badge, Button, Input } from "@rakazo/ui-web";
import { Pencil } from "lucide-react";
import { useState } from "react";
import { rpc } from "../../lib/rpc";

type Field = RecruitingBriefDraft["fields"][number];

/** The role facts every role has a place for; the role agent saves them under the same keys. */
const STANDARD = ["location", "visa_sponsorship", "salary_range", "skills_needed"] as const;
/** Facts that change who is searched for when the page sets them first. */
const SEARCHED = new Set<string>(["location", "visa_sponsorship", "skills_needed"]);

/**
 * The role's facts in the recruiter's words: location, visa sponsorship, salary range, skills
 * needed and any other fact the role holds. Edits save through the same brief the role agent's
 * update writes, as a new version of the role.
 */
export function RoleFacts({
  threadId,
  roleId,
  revision,
  fields,
  labels,
  onSaved,
}: {
  threadId: string;
  roleId: string;
  revision: number;
  fields: readonly Field[];
  /** Display names for field keys; a key without one shows as written. */
  labels: Readonly<Record<string, string>>;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const standardLabels: Record<(typeof STANDARD)[number], string> = {
    location: t`Location`,
    visa_sponsorship: t`Visa sponsorship`,
    salary_range: t`Salary range`,
    skills_needed: t`Skills needed`,
  };
  const others = fields.filter(
    (field) => field.value !== null && !(STANDARD as readonly string[]).includes(field.key),
  );
  const rows = [
    ...STANDARD.map((key) => ({
      key,
      label: standardLabels[key],
      field: fields.find((field) => field.key === key),
    })),
    ...others.map((field) => ({
      key: field.key,
      label: labels[field.key] ?? field.key.replaceAll("_", " "),
      field,
    })),
  ];

  async function save(key: string, value: string | null) {
    setSaving(true);
    setError(null);
    try {
      await rpc.recruiting.editRoleFacts({
        threadId,
        roleId,
        expectedRevision: revision,
        set: [{ key, value, consequential: SEARCHED.has(key) }],
      });
      setEditing(null);
      onSaved();
    } catch (err) {
      const changed = err instanceof ORPCError && err.code === "CONFLICT";
      setError(
        changed
          ? t`This role changed meanwhile. Refresh and try again.`
          : t`Could not save. Try again.`,
      );
      if (changed) onSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2" data-testid="role-facts">
      <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[minmax(8rem,auto)_1fr]">
        {rows.map(({ key, label, field }) => (
          <div key={key} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0">
              {editing === key ? (
                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save(key, text.trim() || null);
                  }}
                >
                  <Input
                    className="h-8 min-w-48 flex-1"
                    aria-label={label}
                    value={text}
                    disabled={saving}
                    autoFocus
                    onChange={(event) => setText(event.target.value)}
                  />
                  <Button type="submit" size="sm" variant="outline" disabled={saving}>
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
                </form>
              ) : (
                <div className="flex items-start gap-1">
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                    {field?.value ?? (
                      <span className="text-muted-foreground">
                        <Trans>Not stated</Trans>
                      </span>
                    )}
                    {field?.state === "conflict" ? (
                      <Badge variant="outline" className="ms-2">
                        <Trans>Conflicting information</Trans>
                      </Badge>
                    ) : field?.value && field.state !== "known" ? (
                      <Badge variant="outline" className="ms-2">
                        <Trans>Unknown</Trans>
                      </Badge>
                    ) : null}
                    {field?.origin === "inferred" ? (
                      <Badge variant="outline" className="ms-2">
                        <Trans>Assumption</Trans>
                      </Badge>
                    ) : null}
                  </span>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t`Edit ${label}`}
                    disabled={saving}
                    onClick={() => {
                      setText(field?.value ?? "");
                      setEditing(key);
                    }}
                  >
                    <Pencil aria-hidden />
                  </Button>
                </div>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {error ? <p className="text-destructive">{error}</p> : null}
    </div>
  );
}
