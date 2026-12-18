import { Trans, useLingui } from "@lingui/react/macro";
import type {
  RecruitingSequenceDraft,
  RecruitingSequenceInput,
  RecruitingSequenceOutput,
} from "@rakazo/contracts";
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
import { rpc } from "../../lib/rpc";
import { useUnsavedChangesWarning } from "../../lib/unsaved-changes";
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
  const serverId = binding.data?.serverId;
  if (binding.loading && !binding.data) return <TabLoading />;
  if (binding.failed)
    return (
      <TabNotice alert>
        <Trans>Could not read these emails. Try refreshing.</Trans>
      </TabNotice>
    );
  if (!serverId)
    return (
      <TabNotice>
        <Trans>Emails can be drafted once a sending address is set up.</Trans>
      </TabNotice>
    );
  return (
    <RoleEmails
      key={`${props.roleId}:${serverId}`}
      roleId={props.roleId}
      serverId={serverId}
      execute={execute}
    />
  );
}

function RoleEmails(props: {
  roleId: string;
  serverId: string;
  execute: (input: RecruitingSequenceInput) => Promise<RecruitingSequenceOutput>;
}) {
  const { roleId, serverId, execute } = props;
  const { t } = useLingui();
  const formId = useId();
  const [data, setData] = useState<RecruitingSequenceOutput>();
  const [steps, setSteps] = useState<Step[]>();
  const [busy, setBusy] = useState(true);
  const [failed, setFailed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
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
  };
  useEffect(() => {
    const current = ++epoch.current;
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
  }, [roleId, serverId, execute]);
  useUnsavedChangesWarning(dirty);
  const campaign = data?.campaign;
  const editable = !campaign || (campaign.editable && Boolean(campaign.revision));
  // Once sending has started, a change reaches people not yet emailed: the recruiter confirms it.
  const sending = Boolean(campaign && campaign.status !== 0);
  const change = (index: number, patch: Partial<Step>) => {
    setSteps((all) => all?.map((step, i) => (i === index ? { ...step, ...patch } : step)));
    setDirty(true);
    setSaved(false);
  };
  const save = async (confirmed = false) => {
    if (!steps?.length || busy || !editable || !data) return;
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
      if (current === epoch.current) {
        accept(result);
        setSaved(true);
      }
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
  return (
    <section aria-label={t`Email drafts`} className="mx-auto w-full max-w-3xl space-y-4 p-4">
      <header className="flex items-center justify-end gap-3">
        <span role="status" className="text-xs text-muted-foreground">
          {busy ? t`Saving…` : dirty ? t`Unsaved changes` : saved ? t`Saved` : ""}
        </span>
        {editable ? (
          <Button type="submit" form={`${formId}-form`} disabled={busy || !dirty}>
            <Trans>Save</Trans>
          </Button>
        ) : null}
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
        <fieldset disabled={busy || !editable} className="space-y-4">
          {steps.map((step, index) => (
            <article key={index} className="space-y-3 rounded-xl border bg-background p-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold">
                  {index === 0 ? t`First email` : t`Follow-up ${index}`}
                </h3>
                {index > 0 ? (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Input
                      type="number"
                      className="h-8 w-16"
                      min={0}
                      max={366}
                      required
                      aria-label={t`Days after the previous email`}
                      value={step.delay_days}
                      onChange={(event) => change(index, { delay_days: Number(event.target.value) })}
                    />
                    <Trans>days later</Trans>
                  </label>
                ) : null}
              </div>
              <Input
                aria-label={t`Subject`}
                maxLength={500}
                required={index === 0}
                placeholder={index === 0 ? t`Subject` : t`Reply in the first email's thread`}
                value={step.subject}
                onChange={(event) => change(index, { subject: event.target.value })}
              />
              <Textarea
                aria-label={t`Message`}
                rows={8}
                required
                value={step.body}
                onChange={(event) => change(index, { body: event.target.value })}
              />
            </article>
          ))}
        </fieldset>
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
