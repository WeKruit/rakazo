import { Trans, useLingui } from "@lingui/react/macro";
import type { Group, RecruitingClientCompany } from "@rakazo/contracts";
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Switch,
  Textarea,
} from "@rakazo/ui-web";
import { PanelLeftOpen, Pencil } from "lucide-react";
import { useId, useState } from "react";
import { Shimmer } from "../../shared/components/ai/primitives";
import { rpc } from "../../shared/rpc";
import { CompanyLogo } from "./CompanyLogo";
import { useKeyedRead } from "./shared";

type FieldKey = "website" | "linkedinUrl" | "industry" | "description" | "pitch" | "descriptor";
type SharedKey = "website" | "linkedinUrl" | "industry" | "description";
const SHARED = new Set<FieldKey>(["website", "linkedinUrl", "industry", "description"]);

/** A web address's host, for the company's logo. */
function hostOf(url: string | null) {
  if (!url) return null;
  return URL.parse(url.includes("://") ? url : `https://${url}`)?.host ?? null;
}

/**
 * One client company's context: what the company is (the same facts as a company record) and how
 * to pitch it, with the company's roles. The page and the role agent save through the same write
 * (recruiting.editClientCompany / recruiting_role client).
 */
export function CompanyContext({
  sectionId,
  roles,
  refreshSignal = 0,
  onOpenRole,
  onOpenNavigation,
}: {
  sectionId: string;
  /** The company's role conversations. */
  roles: readonly Group[];
  refreshSignal?: number;
  onOpenRole: (groupId: string) => void;
  onOpenNavigation?: () => void;
}) {
  const { t } = useLingui();
  const [reload, setReload] = useState(0);
  const hideNameId = useId();
  const read = useKeyedRead<RecruitingClientCompany>(
    JSON.stringify(["client-company", sectionId]),
    (signal) => rpc.recruiting.clientCompany({ sectionId }, { signal }),
    {},
    [refreshSignal, reload],
  );
  const company = read.data;
  const labels: Record<FieldKey, string> = {
    description: t`What the company does`,
    industry: t`Industry`,
    website: t`Website`,
    linkedinUrl: t`LinkedIn page`,
    pitch: t`How to pitch it to candidates`,
    descriptor: t`How to describe it while unnamed`,
  };
  const order: FieldKey[] = ["description", "industry", "website", "linkedinUrl", "pitch"];
  return (
    <section
      aria-label={t`Company`}
      className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4 sm:p-6"
    >
      <header className="flex items-center gap-3">
        {onOpenNavigation ? (
          <Button
            variant="ghost"
            size="icon-sm"
            className="md:hidden"
            aria-label={t`Open navigation`}
            onClick={onOpenNavigation}
          >
            <PanelLeftOpen size={18} aria-hidden />
          </Button>
        ) : null}
        {company ? (
          <CompanyLogo
            name={company.name}
            host={hostOf(company.website ?? company.known?.website ?? null)}
          />
        ) : null}
        <h1 className="min-w-0 truncate text-xl font-semibold" dir="auto">
          {company?.name ?? <Trans>Company</Trans>}
        </h1>
      </header>
      {read.failed && !company ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not load this company. Refresh to try again.</Trans>
        </p>
      ) : !company ? (
        <p role="status" className="text-sm text-muted-foreground">
          <Trans>Loading…</Trans>
        </p>
      ) : (
        <div className="mx-auto grid w-full max-w-4xl gap-4">
          <Card size="sm">
            <CardHeader>
              <CardTitle>
                <Trans>Company context</Trans>
              </CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-x-4 gap-y-3 text-sm sm:grid-cols-[minmax(10rem,auto)_1fr]">
                {order.map((key) => (
                  <CompanyField
                    key={key}
                    sectionId={sectionId}
                    field={key}
                    label={labels[key]}
                    value={company[key]}
                    known={SHARED.has(key) ? (company.known?.[key as SharedKey] ?? null) : null}
                    lookingUp={SHARED.has(key) && company.lookingUp}
                    onSaved={() => setReload((value) => value + 1)}
                  />
                ))}
                <div className="contents">
                  <dt className="text-muted-foreground">
                    <Trans>Name in outreach</Trans>
                  </dt>
                  <dd>
                    <div className="flex items-center gap-2">
                      <Switch
                        id={hideNameId}
                        checked={company.hideName}
                        onCheckedChange={(checked) =>
                          void rpc.recruiting
                            .editClientCompany({ sectionId, change: { hideName: checked } })
                            .then(() => setReload((value) => value + 1))
                            .catch(() => undefined)
                        }
                      />
                      <label htmlFor={hideNameId}>
                        <Trans>Keep the company name hidden</Trans>
                      </label>
                    </div>
                  </dd>
                </div>
                {company.hideName ? (
                  <CompanyField
                    sectionId={sectionId}
                    field="descriptor"
                    label={labels.descriptor}
                    value={company.descriptor}
                    known={null}
                    lookingUp={false}
                    onSaved={() => setReload((value) => value + 1)}
                  />
                ) : null}
              </dl>
            </CardContent>
          </Card>
          <Card size="sm">
            <CardHeader>
              <CardTitle>
                <Trans>Roles</Trans>
              </CardTitle>
            </CardHeader>
            <CardContent>
              {roles.length ? (
                <ul className="space-y-1 text-sm">
                  {roles.map((role) => (
                    <li key={role.id}>
                      <button
                        type="button"
                        className="text-start underline-offset-2 hover:underline"
                        dir="auto"
                        onClick={() => onOpenRole(role.id)}
                      >
                        {role.name}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <Trans>No open roles.</Trans>
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </section>
  );
}

function CompanyField({
  sectionId,
  field,
  label,
  value,
  known,
  lookingUp,
  onSaved,
}: {
  sectionId: string;
  field: FieldKey;
  label: string;
  value: string | null;
  /** The shared company record's value, shown while this account has none. */
  known: string | null;
  /** The company search has not answered yet: the field may still be filled. */
  lookingUp: boolean;
  onSaved: () => void;
}) {
  const { t } = useLingui();
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const long = field === "description" || field === "pitch";
  async function save() {
    setSaving(true);
    setError(false);
    try {
      await rpc.recruiting.editClientCompany({
        sectionId,
        change: { [field]: text.trim() || null },
      });
      setEditing(false);
      onSaved();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="contents">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">
        {editing ? (
          <form
            className="space-y-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            {long ? (
              <Textarea
                aria-label={label}
                value={text}
                disabled={saving}
                autoFocus
                rows={4}
                onChange={(event) => setText(event.target.value)}
              />
            ) : (
              <Input
                className="h-8"
                aria-label={label}
                value={text}
                disabled={saving}
                autoFocus
                onChange={(event) => setText(event.target.value)}
              />
            )}
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="outline" disabled={saving}>
                <Trans>Save</Trans>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={() => setEditing(false)}
              >
                <Trans>Cancel</Trans>
              </Button>
            </div>
            {error ? (
              <p className="text-destructive">
                <Trans>Could not save. Try again.</Trans>
              </p>
            ) : null}
          </form>
        ) : (
          <div className="flex items-start gap-1">
            <span className="min-w-0 flex-1 whitespace-pre-wrap break-words" dir="auto">
              {value ??
                known ??
                (lookingUp ? (
                  <Shimmer>
                    <Trans>Looking it up…</Trans>
                  </Shimmer>
                ) : (
                  <span className="text-muted-foreground">
                    <Trans>Not known yet</Trans>
                  </span>
                ))}
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t`Edit ${label}`}
              onClick={() => {
                setText(value ?? known ?? "");
                setEditing(true);
              }}
            >
              <Pencil aria-hidden />
            </Button>
          </div>
        )}
      </dd>
    </div>
  );
}
