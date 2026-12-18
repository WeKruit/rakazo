import { Trans } from "@lingui/react/macro";
import type { RecruitingSequenceInput } from "@rakazo/contracts";
import { useCallback } from "react";
import { rpc } from "../../lib/rpc";
import { SequenceEditor } from "./SequenceEditor";
import { TabLoading, TabNotice, useKeyedRead } from "./shared";

type Conversation = { groupId: string } | { botId: string };

/**
 * The role's one set of emails (first email and follow-ups), the same set Kruit drafts and sends,
 * opened straight from the role's own navigation and saved through the same operation.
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
    <SequenceEditor
      key={`${props.roleId}:${serverId}`}
      roleId={props.roleId}
      spaceId={props.spaceId}
      serverId={serverId}
      execute={execute}
      onAskAgent={props.onAskChat}
    />
  );
}
