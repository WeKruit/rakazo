import type { FeedbackReason, MessageFeedbackDetail } from "@rakazo/contracts";
import { FEEDBACK_REASONS } from "@rakazo/contracts";
import { useEffect, useState } from "react";
import { Modal, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { mobileTokens } from "../lib/appearance";
import { useI18n } from "../lib/i18n";
import { useMobileTokens, useThemedStyles } from "../lib/native";
import { NativeActionButton } from "./native-action-button";

/** Asked after a 👎, as in ChatGPT and Claude: the rating is already saved; this adds why. */
export function ReplyFeedbackSheet({
  visible,
  onSubmit,
  onClose,
}: {
  visible: boolean;
  onSubmit: (feedback: MessageFeedbackDetail) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const insets = useSafeAreaInsets();
  const [reasons, setReasons] = useState<FeedbackReason[]>([]);
  const [note, setNote] = useState("");
  useEffect(() => {
    if (!visible) return;
    setReasons([]);
    setNote("");
  }, [visible]);
  const label: Record<FeedbackReason, string> = {
    wrong_facts: t("Wrong facts"),
    ignored_request: t("Didn't do what I asked"),
    weak_candidates: t("Candidates don't fit"),
    stopped_early: t("Stopped before finishing"),
    unclear: t("Too long or unclear"),
    other: t("Other"),
  };
  const empty = reasons.length === 0 && !note.trim();
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onRequestClose={onClose}
    >
      <View
        accessibilityViewIsModal
        style={[
          styles.sheet,
          // Page sheets clear the notch on iOS; Android modals are full-screen.
          {
            paddingTop: Platform.OS === "ios" ? 12 : insets.top + 12,
            paddingBottom: insets.bottom,
          },
        ]}
      >
        <View style={styles.header}>
          <NativeActionButton fill={false} label={t("Skip")} onPress={onClose} prominence="plain" />
          <NativeActionButton
            fill={false}
            label={t("Send")}
            disabled={empty}
            onPress={() => onSubmit({ reasons, ...(note.trim() ? { note: note.trim() } : {}) })}
            prominence="primary"
          />
        </View>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.title}>
            {t("What went wrong?")}
          </Text>
          <View style={styles.reasons}>
            {FEEDBACK_REASONS.map((reason) => (
              <NativeActionButton
                key={reason}
                fill={false}
                size="compact"
                prominence="secondary"
                label={label[reason]}
                selected={reasons.includes(reason)}
                onPress={() =>
                  setReasons((current) =>
                    current.includes(reason)
                      ? current.filter((item) => item !== reason)
                      : [...current, reason],
                  )
                }
              />
            ))}
          </View>
          <TextInput
            accessibilityLabel={t("Tell us more")}
            placeholder={t("Tell us more (optional)")}
            placeholderTextColor={tokens.mutedForeground}
            value={note}
            onChangeText={setNote}
            maxLength={2000}
            multiline
            style={[styles.input, { borderColor: tokens.border, color: tokens.foreground }]}
          />
        </ScrollView>
      </View>
    </Modal>
  );
}

function createStyles() {
  const tokens = mobileTokens();
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: tokens.background },
    header: { flexDirection: "row", justifyContent: "space-between", padding: 16 },
    content: { gap: 16, paddingHorizontal: 20, paddingBottom: 40 },
    title: { color: tokens.foreground, fontSize: 20, fontWeight: "600" },
    reasons: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    input: {
      minHeight: 96,
      borderRadius: 12,
      borderWidth: 1,
      paddingHorizontal: 12,
      paddingVertical: 9,
      fontSize: 16,
      textAlignVertical: "top",
    },
  });
}
