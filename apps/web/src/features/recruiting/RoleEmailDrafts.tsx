import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingSequenceDraft,
  RecruitingSequenceInput,
  RecruitingSequenceOutput,
} from "@rakazo/contracts";
import { emailFieldsToMarkers, emailMarkersToFields, fillEmailFields } from "@rakazo/core";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Input,
  Textarea,
} from "@rakazo/ui-web";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { rpc } from "../../shared/rpc";
import { useUnsavedChangesWarning } from "../../shared/unsaved-changes";
import { RoleEmailTabs } from "./RoleEmailTabs";
import { sequenceDraftNonce } from "./sequenceDraftNonce";
import { TabLoading, TabNotice, useKeyedRead } from "./shared";

type Conversation = { groupId: string } | { botId: string };
type Step = RecruitingSequenceDraft["steps"][number];

/**
 * The role's one set of emails (first email and follow-ups), the same set Kruit drafts and sends,
 * opened straight from the role's own navigation and saved through the same operation. Only the
 * emails are shown and edited: the sending mailbox and hours stay as saved and out of sight.
 */
export function RoleEmailDrafts(props: {
  roleId: string;
  spaceId?: string;
  conversation: Conversation;
  refreshSignal?: unknown;
  onAskChat?: (message: string) => void;
}) {
  const { conversation } = props;
  const binding = useKeyedRead(
    JSON.stringify(["role-email-drafts", conversation, props.roleId]),
    () => rpc.recruiting.roleCampaign(conversation),
    {},
    props.refreshSignal,
  );
  const execute = useCallback(
    (command: RecruitingSequenceInput) =>
      rpc.recruiting.sequenceDraft({ ...conversation, command }),
    [conversation],
  );
  // The emails are read beside the role's campaign, not after it (stage 12-19: the tab took
  // 5.6–7.8 s waiting for one, then the other); without a server the read uses the role's own.
  const firstRead = useKeyedRead(
    JSON.stringify(["role-email-drafts-read", conversation, props.roleId]),
    () => execute({ operation: "read", roleId: props.roleId }),
    {},
    props.refreshSignal,
  );
  const serverId = binding.data?.serverId;
  const content =
    binding.loading && !binding.data ? (
      <TabLoading />
    ) : binding.failed ? (
      <TabNotice alert>
        <Trans>Could not read these emails. Try refreshing.</Trans>
      </TabNotice>
    ) : !serverId ? (
      <TabNotice>
        <Trans>No emails yet. Ask in the conversation to draft them.</Trans>
      </TabNotice>
    ) : firstRead.loading && !firstRead.data ? (
      <TabLoading />
    ) : (
      <RoleEmails
        key={`${props.roleId}:${serverId}`}
        roleId={props.roleId}
        serverId={serverId}
        execute={execute}
        initial={firstRead.data}
      />
    );
  // The Drafts tab of the role's Emails page (user 12-18: one Emails page, drafts as a tab).
  return (
    <section className="recruiting-workspace-main min-w-0 flex-1 p-4 md:p-8">
      <header className="mb-6">
        <h1 className="text-xl font-semibold">
          <Trans>Emails</Trans>
        </h1>
      </header>
      <RoleEmailTabs current="drafts" />
      {content}
    </section>
  );
}

function RoleEmails(props: {
  roleId: string;
  serverId: string;
  execute: (input: RecruitingSequenceInput) => Promise<RecruitingSequenceOutput>;
  /** The read made beside the campaign's; without it this reads once itself. */
  initial?: RecruitingSequenceOutput;
}) {
  const { roleId, serverId, execute, initial } = props;
  const { t } = useLingui();
  const formId = useId();
  const [data, setData] = useState<RecruitingSequenceOutput>();
  const [steps, setSteps] = useState<Step[]>();
  const [editing, setEditing] = useState(false);
  const editingRef = useRef(false);
  editingRef.current = editing;
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const epoch = useRef(0);
  const clientNonce = useMemo(
    () => sequenceDraftNonce(JSON.stringify([roleId, serverId, "role-emails"])),
    [roleId, serverId],
  );
  const accept = (result: RecruitingSequenceOutput) => {
    setData(result);
    setSteps(result.campaign?.steps.length ? result.campaign.steps : (result.savedEmail ?? []));
    setDirty(false);
    setEditing(false);
  };
  useEffect(() => {
    const current = ++epoch.current;
    if (initial) {
      // A live refresh never replaces emails the recruiter is editing.
      if (!editingRef.current) accept(initial);
      setBusy(false);
      return;
    }
    setBusy(true);
    setFailed(false);
    execute({ operation: "read", roleId, serverId })
      .then((result) => {
        if (epoch.current === current) accept(result);
      })
      .catch(() => {
        if (epoch.current === current) setFailed(true);
      })
      .finally(() => {
        if (epoch.current === current) setBusy(false);
      });
  }, [roleId, serverId, execute, initial]);
  useUnsavedChangesWarning(dirty);
  const campaign = data?.campaign;
  const editable = !campaign || (campaign.editable && Boolean(campaign.revision));
  // Once sending has started, a change reaches people not yet emailed: the recruiter confirms it.
  const sending = Boolean(campaign && campaign.status !== 0);
  const person = data?.example ?? {};
  const personName = [person.first_name, person.last_name].filter(Boolean).join(" ");
  const change = (index: number, patch: Partial<Step>) => {
    setSteps((all) => all?.map((step, i) => (i === index ? { ...step, ...patch } : step)));
    setDirty(true);
  };
  const cancel = () => {
    setSteps(campaign?.steps.length ? campaign.steps : (data?.savedEmail ?? []));
    setDirty(false);
    setEditing(false);
  };
  const save = async (confirmed = false) => {
    if (!steps?.length || busy || !editable || !data) return;
    if (!dirty) return setEditing(false);
    if (sending && !confirmed) return setConfirm(true);
    const current = epoch.current;
    setBusy(true);
    setFailed(false);
    const draft = { name: campaign?.name ?? data.roleTitle, steps };
    try {
      const result = await execute(
        campaign
          ? {
              operation: "save",
              roleId,
              serverId,
              campaignId: campaign.id,
              draft,
              expectedRevision: campaign.revision!,
              ...(sending ? { confirmChange: true as const } : {}),
            }
          : { operation: "create", roleId, serverId, draft, clientNonce },
      );
      if (current === epoch.current) accept(result);
    } catch {
      if (current === epoch.current) setFailed(true);
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  };
  if (busy && !data) return <TabLoading />;
  if (!steps?.length)
    return failed ? (
      <TabNotice alert>
        <Trans>Could not read these emails. Try refreshing.</Trans>
      </TabNotice>
    ) : (
      <TabNotice>
        <Trans>No emails yet. Ask in the conversation to draft them.</Trans>
      </TabNotice>
    );
  // Filled in for the role's first named person; with nobody yet, each name shows where it goes.
  const shownText = (text: string) =>
    person.first_name ? fillEmailFields(text, person) : emailFieldsToMarkers(text);
  const firstSubject = shownText(steps[0]?.subject ?? "");
  // Follow-ups go out a number of days after the email before them; the page shows the day each
  // one lands, counted from the first.
  return (
    <section aria-label={t`Drafts`} className="w-full max-w-3xl space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {editing || !personName ? (
            <Trans>Names in brackets are filled in for each person.</Trans>
          ) : (
            <Trans>As {personName} will get them</Trans>
          )}
        </p>
        <div className="flex items-center gap-2">
          {editing ? (
            <>
              <Button variant="ghost" onClick={cancel} disabled={busy}>
                <Trans>Cancel</Trans>
              </Button>
              <Button type="submit" form={`${formId}-form`} disabled={busy}>
                {busy ? t`Saving…` : t`Save`}
              </Button>
            </>
          ) : editable ? (
            <Button variant="outline" onClick={() => setEditing(true)}>
              <Trans>Edit</Trans>
            </Button>
          ) : null}
        </div>
      </header>
      {failed ? (
        <p role="alert" className="text-sm text-destructive">
          <Trans>Could not load or save these emails. Reopen them to try again.</Trans>
        </p>
      ) : null}
      <form
        id={`${formId}-form`}
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {steps.map((step, index) => {
          const label = index === 0 ? t`First email` : t`Follow-up ${index}`;
          const when =
            index === 0
              ? null
              : step.delay_days === 1
                ? t`1 day later`
                : t`${step.delay_days} days later`;
          return (
            <article key={index} aria-label={label} className="rounded-xl border bg-card">
              <div className="flex items-center gap-2 border-b px-5 py-3 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{label}</span>
                {when && !editing ? <span>· {when}</span> : null}
                {index > 0 && editing ? (
                  <span className="ml-auto flex items-center gap-2">
                    <Input
                      type="number"
                      min={0}
                      max={30}
                      className="h-7 w-16"
                      aria-label={t`Days after the previous email`}
                      value={step.delay_days}
                      onChange={(event) =>
                        change(index, { delay_days: Number(event.target.value) })
                      }
                    />
                    <Trans>days later</Trans>
                  </span>
                ) : null}
              </div>
              {editing ? (
                <fieldset disabled={busy} className="space-y-3 p-5">
                  <Input
                    aria-label={t`Subject`}
                    required={index === 0}
                    value={emailFieldsToMarkers(step.subject)}
                    placeholder={index === 0 ? t`Subject` : t`Reply in the first email's thread`}
                    onChange={(event) =>
                      change(index, { subject: emailMarkersToFields(event.target.value) })
                    }
                  />
                  <Textarea
                    aria-label={t`Message`}
                    required
                    rows={Math.max(8, step.body.split("\n").length + 1)}
                    className="text-sm leading-relaxed"
                    value={emailFieldsToMarkers(step.body)}
                    onChange={(event) =>
                      change(index, { body: emailMarkersToFields(event.target.value) })
                    }
                  />
                </fieldset>
              ) : (
                <div className="space-y-3 px-5 py-4">
                  <p className="font-medium">
                    {shownText(step.subject).trim() || (
                      <span className="text-muted-foreground">Re: {firstSubject}</span>
                    )}
                  </p>
                  <p className="whitespace-pre-wrap text-sm leading-relaxed">
                    {shownText(step.body)}
                  </p>
                </div>
              )}
            </article>
          );
        })}
      </form>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Change emails that are already sending?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                People not yet reached get the new version. Emails already sent stay as they were.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Keep editing</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirm(false);
                void save(true);
              }}
            >
              <Trans>Change emails</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
