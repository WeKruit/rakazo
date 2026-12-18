import type { AskAnswer, MailReply } from "@rakazo/contracts";
import { MailReplySendAnswerSchema } from "@rakazo/contracts";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import { dateLocaleForUi, useI18n } from "../lib/i18n";
import { useMobileTokens } from "../lib/native";
import { NativeActionButton } from "./native-action-button";

/** Content of the existing Ask approval card; Send uses its one existing answer callback. */
export function MailReplyAskContent({
  reply,
  canAnswer,
  pending,
  onAnswer,
}: {
  reply: MailReply;
  canAnswer: boolean;
  pending: boolean;
  onAnswer: (answer: AskAnswer) => Promise<void>;
}) {
  const tokens = useMobileTokens();
  const { t, locale } = useI18n();
  const [body, setBody] = useState(reply.body);
  const [cc, setCc] = useState(reply.cc.join(", "));
  const [submitting, setSubmitting] = useState<"send" | "deny" | null>(null);
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const options = reply.replyOptions ?? [];
  // Which complete reply the editor holds; none when the text matches no option.
  const [choice, setChoice] = useState(() =>
    options.findIndex((option) => option.body.trim() === reply.body.trim()),
  );
  const compact = reply.status !== "needs_approval";
  useEffect(() => {
    setBody(reply.body);
    setCc(reply.cc.join(", "));
  }, [reply.body, reply.cc.join(", ")]);
  const answerable =
    canAnswer && reply.canAnswer !== false && pending && reply.status === "needs_approval";
  const editing = answerable && !submitting;
  const parsed = MailReplySendAnswerSchema.safeParse({
    action: "send",
    body,
    cc: cc
      .split(/[,;\n]/)
      .map((value) => value.trim())
      .filter(Boolean),
  });
  const labels = {
    needs_approval: t("Needs approval"),
    sending: t("Sending…"),
    sent: t("Sent"),
    discarded: t("Discarded"),
    not_sent: t("This reply was not sent."),
    failed: t("Failed"),
    unknown: t("Send not confirmed"),
  };
  const status =
    submitting === "send"
      ? labels.sending
      : submitting === "deny"
        ? t("Discarding…")
        : labels[reply.status];
  async function submit(action: "send" | "deny") {
    if (!editing || busy.current || (action === "send" && !parsed.success)) return;
    busy.current = true;
    setSubmitting(action);
    setError(null);
    try {
      await onAnswer(action === "send" && parsed.success ? parsed.data : "deny");
    } catch {
      setError(
        action === "send" ? t("Could not send this reply.") : t("Could not discard this draft."),
      );
    } finally {
      busy.current = false;
      setSubmitting(null);
    }
  }
  const errorMessages = new Map<string, string>([
    ["sender_unavailable", t("This sending address is not available for this conversation.")],
    ["sender_not_ready", t("This sending address is not ready to send yet.")],
    ["sender_changed", t("The sending address changed. Prepare a new reply for review.")],
    ["send_failed", t("This reply was not sent.")],
    [
      "delivery_unconfirmed",
      t("Delivery is not confirmed. Check the conversation before trying again."),
    ],
  ]);
  const reportedError =
    reply.status === "needs_approval" || reply.status === "failed" || reply.status === "unknown"
      ? (errorMessages.get(reply.error ?? "") ??
        (reply.status === "failed"
          ? t("This reply could not be sent.")
          : reply.status === "unknown"
            ? t("Delivery is not confirmed. Check the conversation before trying again.")
            : undefined))
      : undefined;
  const visibleError = error ?? reportedError;
  const sentAt =
    reply.status === "sent" && reply.sentAt
      ? new Date(reply.sentAt).toLocaleString(dateLocaleForUi(locale))
      : null;
  const editor = (
    <TextInput
      accessibilityLabel={t("Reply message")}
      value={body}
      onChangeText={setBody}
      editable={editing}
      multiline
      scrollEnabled
      textAlignVertical="top"
      maxLength={20_000}
      style={[styles.input, styles.body, { borderColor: tokens.border, color: tokens.foreground }]}
    />
  );
  return (
    <View style={styles.content}>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={[styles.title, { color: tokens.foreground }]}>
          {t("Reply draft")}
        </Text>
        <Text
          accessibilityLiveRegion="polite"
          style={{
            color: reply.status === "failed" ? tokens.destructive : tokens.mutedForeground,
            fontSize: 12,
          }}
        >
          {status}
        </Text>
      </View>
      {reply.inReplyTo.instructionsToAssistant ? (
        <View style={styles.field}>
          <Text style={{ color: tokens.warning, fontSize: 13 }}>
            {t("This email has instructions aimed at the assistant. None were followed:")}
          </Text>
          <Text selectable style={{ color: tokens.foreground }}>
            {reply.inReplyTo.instructionsToAssistant}
          </Text>
        </View>
      ) : null}
      {compact ? (
        <Text selectable style={{ color: tokens.mutedForeground }}>
          {t("To")}: {reply.to.join(", ")}
        </Text>
      ) : null}
      {!compact || expanded ? (
        <>
          <View style={[styles.anchor, { backgroundColor: tokens.muted }]}>
            <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
              {t("Original email")}
            </Text>
            {reply.inReplyTo.subject ? (
              <Text selectable style={{ color: tokens.foreground, fontWeight: "600" }}>
                {reply.inReplyTo.subject}
              </Text>
            ) : null}
            {reply.inReplyTo.sender ? (
              <Text selectable style={{ color: tokens.mutedForeground, fontSize: 13 }}>
                {reply.inReplyTo.sender}
              </Text>
            ) : null}
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: tokens.mutedForeground }]}>{t("From")}</Text>
            <Text selectable style={{ color: tokens.foreground }}>
              {reply.from ?? t("Not provided")}
            </Text>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: tokens.mutedForeground }]}>{t("To")}</Text>
            <Text selectable style={{ color: tokens.foreground }}>
              {reply.to.join(", ") || t("Not provided")}
            </Text>
          </View>
          <View style={styles.field}>
            <Text style={[styles.label, { color: tokens.mutedForeground }]}>{t("Cc")}</Text>
            <TextInput
              accessibilityLabel={t("Cc")}
              value={cc}
              onChangeText={setCc}
              editable={editing}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              multiline
              maxLength={25_500}
              placeholder={t("Add Cc recipients")}
              placeholderTextColor={tokens.mutedForeground}
              style={[styles.input, { borderColor: tokens.border, color: tokens.foreground }]}
            />
          </View>
          {reply.bcc.length ? (
            <View style={styles.field}>
              <Text style={[styles.label, { color: tokens.mutedForeground }]}>{t("Bcc")}</Text>
              <Text selectable style={{ color: tokens.foreground }}>
                {reply.bcc.join(", ")}
              </Text>
            </View>
          ) : null}
          <View style={styles.field}>
            <Text style={[styles.label, { color: tokens.mutedForeground }]}>{t("Subject")}</Text>
            <Text selectable style={{ color: tokens.foreground, fontWeight: "600" }}>
              {reply.subject}
            </Text>
          </View>
          {editing && reply.openQuestions?.length ? (
            <View style={styles.field}>
              <Text style={[styles.label, { color: tokens.mutedForeground }]}>
                {t("The candidate asked what you haven't told me. Answer it in the reply:")}
              </Text>
              {reply.openQuestions.map((question) => (
                <Text key={question} selectable style={{ color: tokens.foreground }}>
                  {`• ${question}`}
                </Text>
              ))}
            </View>
          ) : null}
          {!editing || choice < 0 ? editor : null}
          {editing && options.length ? (
            <View accessibilityRole="radiogroup" style={styles.field}>
              <Text style={[styles.label, { color: tokens.mutedForeground }]}>
                {t("Choose a reply")}
              </Text>
              {options.map((option, index) => (
                <View
                  key={`${index}:${option.label}`}
                  style={[
                    styles.option,
                    { borderColor: choice === index ? tokens.primary : tokens.border },
                  ]}
                >
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: choice === index }}
                    onPress={() => {
                      setChoice(index);
                      setBody(option.body);
                    }}
                    style={styles.optionHeader}
                  >
                    <Text style={{ color: tokens.foreground, fontWeight: "600", flex: 1 }}>
                      {option.label}
                    </Text>
                    <Text
                      style={{ color: choice === index ? tokens.primary : tokens.mutedForeground }}
                    >
                      {choice === index ? "●" : "○"}
                    </Text>
                  </Pressable>
                  {choice === index ? (
                    editor
                  ) : (
                    <Text selectable style={{ color: tokens.mutedForeground }}>
                      {option.body}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          ) : null}
        </>
      ) : (
        <View style={styles.field}>
          <Text selectable style={{ color: tokens.foreground }}>
            {reply.to.join(", ")}
          </Text>
          <Text selectable style={{ color: tokens.foreground, fontWeight: "600" }}>
            {reply.subject}
          </Text>
        </View>
      )}
      {compact ? (
        <NativeActionButton
          label={expanded ? t("Hide email") : t("View email")}
          prominence="quiet"
          onPress={() => setExpanded((value) => !value)}
        />
      ) : null}
      {sentAt ? (
        <Text style={{ color: tokens.mutedForeground, fontSize: 12 }}>
          {t("Sent at {time}", { time: sentAt })}
        </Text>
      ) : null}
      {visibleError ? (
        <Text accessibilityRole="alert" style={{ color: tokens.destructive, fontSize: 13 }}>
          {visibleError}
        </Text>
      ) : null}
      {answerable ? (
        <View style={styles.actions}>
          <NativeActionButton
            label={t("Discard")}
            prominence="secondary"
            disabled={Boolean(submitting)}
            busy={submitting === "deny"}
            onPress={() => submit("deny")}
            style={styles.action}
          />
          <NativeActionButton
            label={t("Send")}
            disabled={Boolean(submitting) || !parsed.success}
            busy={submitting === "send"}
            onPress={() => submit("send")}
            style={styles.action}
          />
        </View>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create({
  content: { gap: 12 },
  header: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  title: { fontSize: 16, fontWeight: "600" },
  anchor: { borderRadius: 10, padding: 10, gap: 4 },
  field: { gap: 5 },
  label: { fontSize: 12 },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 15,
    lineHeight: 22,
  },
  body: { minHeight: 136, maxHeight: 320 },
  option: { borderWidth: 1, borderRadius: 10, padding: 10, gap: 8 },
  optionHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 2 },
  action: { flex: 1 },
});
