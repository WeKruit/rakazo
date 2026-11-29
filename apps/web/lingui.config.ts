import { defineConfig } from "@lingui/conf";
import { formatter } from "@lingui/format-po";

// Optional pages and recruiting views already sit behind lazy UI boundaries.
const deferredPages = [
  "src/components/AskCard.tsx",
  "src/pages/shell/message-cards.tsx",
  "src/pages/shell/dialogs.tsx",
  "src/components/ComputerUpdateProgress.tsx",
  "src/components/LiveWork.tsx",
  "src/pages/shell/bot-panel.tsx",
  "src/pages/shell/bot-credentials.tsx",
  "src/components/ApprovalRulesSettings.tsx",

  "src/pages/recruiting/CrmHistory.tsx",
  "src/pages/recruiting/CandidatePresentation.tsx",
  "src/pages/recruiting/SchedulingPlan.tsx",
  "src/pages/recruiting/HomeDashboard.tsx",
  "src/pages/recruiting/AccountRecruitingView.tsx",
  "src/pages/recruiting/RecruitingRoutines.tsx",
  "src/pages/recruiting/DetailPanel.tsx",
  "src/pages/recruiting/RecruitingSupplementaryTab.tsx",
  "src/pages/recruiting/InterviewCalendar.tsx",
  "src/pages/recruiting/RecruitingRoleTab.tsx",
  "src/pages/recruiting/ActivityTab.tsx",
  "src/pages/recruiting/fieldLabels.ts",
  "src/pages/recruiting/SourceDocuments.tsx",
  "src/pages/recruiting/RecruitingLegacyResults.tsx",
  "src/pages/recruiting/InterviewTab.tsx",
  "src/pages/recruiting/CandidateFeedback.tsx",
  "src/pages/recruiting/RecruitingSummary.tsx",
  "src/pages/recruiting/SequenceTab.tsx",
  "src/pages/recruiting/CandidateDetailDialog.tsx",

  "src/pages/AccountSettingsOverlay.tsx",
  "src/pages/ActivityList.tsx",
  "src/pages/Artifacts.tsx",
  "src/pages/BillingSettingsPanel.tsx",
  "src/pages/Board.tsx",
  "src/pages/BotContextMenu.tsx",
  "src/pages/GroupPanel.tsx",
  "src/pages/HostComputerPrompt.tsx",
  "src/pages/IntegrationSetup.tsx",
  "src/pages/KnowledgeSection.tsx",
  "src/pages/LocalSettings.tsx",
  "src/pages/McpOAuthCallback.tsx",
  "src/pages/ModelSettingsControls.tsx",
  "src/pages/ModelSettingsOverlay.tsx",
  "src/pages/Onboarding.tsx",
  "src/pages/Paywall.tsx",
  "src/pages/PeerMessagesOverlay.tsx",
  "src/pages/PluginsOverlay.tsx",
  "src/pages/RecruitingCorrespondence.tsx",
  "src/pages/RoutineEditor.tsx",
  "src/pages/RoutineList.tsx",
  "src/pages/RoutineRunHistory.tsx",
  "src/pages/RoutineSchedule.tsx",
  "src/pages/ScratchpadSection.tsx",
  "src/pages/SettingsOverlay.tsx",
  "src/pages/SpaceSearch.tsx",
  "src/pages/VoiceSettingsOverlay.tsx",
  "src/pages/Welcome.tsx",
];

export default defineConfig({
  sourceLocale: "en",
  locales: ["en", "de", "ko", "tr", "hi", "pt-BR", "zh-CN", "es", "ru", "fr"],
  catalogs: [
    {
      path: "<rootDir>/src/locales/{locale}/messages",
      include: deferredPages,
      exclude: ["**/locales/**", "**/*.test.*"],
    },
    {
      path: "<rootDir>/src/locales/{locale}/startup",
      include: ["src"],
      exclude: ["**/locales/**", "**/*.test.*", ...deferredPages],
    },
  ],
  compileNamespace: "es",
  // Keep file paths in `#:` origins, but drop line numbers. A shift in a large
  // source file otherwise rewrites the same reference in every locale catalog.
  format: formatter({ lineNumbers: false }),
});
