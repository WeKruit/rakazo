import { useLingui } from "@lingui/react/macro";
import type { UsageCosts } from "@rakazo/contracts";
import { Button, Dialog, DialogClose, DialogContent, DialogTitle } from "@rakazo/ui-web";
import {
  Activity,
  BookOpen,
  ChartNoAxesCombined,
  CloudDownload,
  Cpu,
  CreditCard,
  Gauge,
  MessageSquareText,
  Monitor,
  NotebookText,
  Settings,
  ShieldCheck,
  Volume2,
  XIcon,
} from "lucide-react";
import type { ComponentType } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { computersAreUnavailable } from "../components/ComputersUnavailableHint";
import { lazyPanel } from "../components/ErrorBoundary";
import { withFeatureMessages } from "../lib/i18n";
import {
  ComputerSettingsPanel,
  GeneralSettingsPanels,
  UpdatesSettingsPanel,
  UsageSettingsPanel,
} from "./AccountSettingsOverlay";
import { AiDataSettingsPanel } from "./AiDataSettingsPanel";
import { BillingSettingsPanel } from "./BillingSettingsPanel";
import { FeedbackSettingsPanel } from "./FeedbackSettingsPanel";
import { InternalCostsSettingsPanel } from "./InternalCostsSettingsPanel";
import { AgentSkills, SpaceMemorySection } from "./KnowledgeSection";
import { VoiceSettingsOverlay } from "./VoiceSettingsOverlay";
import { WorkMetricsSettingsPanel } from "./WorkMetricsSettingsPanel";

const ModelSettingsOverlay = lazyPanel(() =>
  withFeatureMessages(() => import("./ModelSettingsOverlay")).then(
    (module) => module.ModelSettingsOverlay,
  ),
);

export type SettingsSection =
  | "general"
  | "ai-data"
  | "skills"
  | "memory"
  | "models"
  | "voice"
  | "usage"
  | "internal-costs"
  | "work-metrics"
  | "feedback"
  | "computer"
  | "billing"
  | "updates";

type NavItem = {
  id: SettingsSection;
  label: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
};

export function SettingsOverlay({
  email,
  name,
  usage,
  onUsageOpen,
  onSkillsChange,
  onSectionChange,
  onDraftRevoked,
  connectionsOpen,
  initialSection = "general",
  isDeploymentOwner = false,
  billingEnabled = false,
  sandboxProvider,
  onSandboxProviderChange,
  onClose,
  onVoiceStatusMaybeChanged,
}: {
  email?: string | null;
  name: string;
  usage?: UsageCosts | null;
  onUsageOpen: () => void;
  onSkillsChange?: () => void;
  onSectionChange?: (section: SettingsSection) => void;
  onDraftRevoked?: () => void;
  connectionsOpen?: boolean;
  initialSection?: SettingsSection;
  isDeploymentOwner?: boolean;
  billingEnabled?: boolean;
  sandboxProvider?: string | null;
  onSandboxProviderChange?: (sandboxProvider: string) => void;
  onClose: () => void;
  onVoiceStatusMaybeChanged?: () => void | Promise<void>;
}) {
  const { t } = useLingui();
  const panelRef = useRef<HTMLDivElement>(null);
  const usageRef = useRef<HTMLDivElement>(null);
  const [requestedSection, setSection] = useState<SettingsSection>(initialSection);
  const section =
    !isDeploymentOwner && ["models", "voice", "updates"].includes(requestedSection)
      ? "general"
      : requestedSection;
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [keepComputerRecovery, setKeepComputerRecovery] = useState(false);
  const recoveryHoldTimer = useRef<number | undefined>(undefined);
  const showComputer =
    keepComputerRecovery || (isDeploymentOwner && computersAreUnavailable(sandboxProvider));
  const panelBusy = voiceBusy;
  const releaseComputerRecovery = useCallback(() => {
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = undefined;
    setKeepComputerRecovery(false);
  }, []);
  const holdComputerRecovery = useCallback(() => {
    setKeepComputerRecovery(true);
    window.clearTimeout(recoveryHoldTimer.current);
    recoveryHoldTimer.current = window.setTimeout(() => {
      recoveryHoldTimer.current = undefined;
      setKeepComputerRecovery(false);
    }, 4000);
  }, []);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  useEffect(() => {
    if (!showComputer && section === "computer") setSection("general");
  }, [showComputer, section]);

  useEffect(() => {
    if (!billingEnabled && section === "billing") setSection("general");
  }, [billingEnabled, section]);

  useEffect(() => {
    if (
      usage &&
      !usage.canViewInternalCosts &&
      (section === "internal-costs" || section === "work-metrics" || section === "feedback")
    )
      setSection("usage");
  }, [usage, section]);

  useEffect(() => {
    if (section !== "computer") releaseComputerRecovery();
  }, [section, releaseComputerRecovery]);
  useEffect(() => () => window.clearTimeout(recoveryHoldTimer.current), []);

  useEffect(() => {
    onUsageOpen();
    if (section === "usage") {
      usageRef.current?.focus();
    }
  }, [section, onUsageOpen]);

  const navItems = (
    [
      { id: "general", label: t`General`, icon: Settings },
      { id: "ai-data", label: t`AI data`, icon: ShieldCheck },
      { id: "memory", label: t`Memory`, icon: NotebookText },
      { id: "skills", label: t`Skills`, icon: BookOpen },
      { id: "models", label: t`Models`, icon: Cpu },
      { id: "voice", label: t`Voice`, icon: Volume2 },
      { id: "usage", label: t`Usage`, icon: Gauge },
      ...(usage?.canViewInternalCosts
        ? [
            { id: "internal-costs" as const, label: t`Internal Costs`, icon: ChartNoAxesCombined },
            { id: "work-metrics" as const, label: t`Work Metrics`, icon: Activity },
            { id: "feedback" as const, label: t`Feedback`, icon: MessageSquareText },
          ]
        : []),
      ...(showComputer ? [{ id: "computer" as const, label: t`Computer`, icon: Monitor }] : []),
      ...(billingEnabled ? [{ id: "billing" as const, label: t`Billing`, icon: CreditCard }] : []),
      { id: "updates", label: t`Updates`, icon: CloudDownload },
    ] satisfies NavItem[]
  ).filter((item) => isDeploymentOwner || !["models", "voice", "updates"].includes(item.id));

  const sectionTitle =
    navItems.find((item) => item.id === section)?.label ??
    (section === "general" ? t`General` : t`Settings`);

  const closeLabel =
    section === "models"
      ? t`Close model settings`
      : section === "voice"
        ? t`Close voice settings`
        : t`Close user settings`;

  async function refreshVoiceStatus() {
    await onVoiceStatusMaybeChanged?.();
  }

  function leaveSettings(next: () => void) {
    if (panelBusy) return;
    void refreshVoiceStatus().finally(next);
  }

  function requestClose() {
    leaveSettings(onClose);
  }

  const widePane = section === "models" || section === "voice" || section === "internal-costs";

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        if (open) return;
        if (panelBusy) {
          details.cancel();
          return;
        }
        requestClose();
      }}
    >
      <DialogContent
        ref={panelRef}
        data-testid="user-settings"
        data-settings-section={section}
        showCloseButton={false}
        initialFocus={() =>
          section === "usage" ? (usageRef.current ?? panelRef.current) : panelRef.current
        }
        className={`flex max-h-[calc(100%-2rem)] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-h-[calc(100%-5rem)] ${
          widePane
            ? "h-[min(760px,calc(100%-2rem))] w-[min(1080px,calc(100%-2rem))] sm:max-w-[1080px]"
            : "h-[min(720px,calc(100%-2rem))] w-[min(920px,calc(100%-2rem))] sm:max-w-[920px]"
        }`}
      >
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav
            data-testid="settings-nav"
            aria-label={t`Settings`}
            className="flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-border px-3 py-3 md:w-[200px] md:flex-col md:overflow-y-auto md:border-b-0 md:border-e md:px-3 md:py-4"
          >
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = item.id === section;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`settings-nav-${item.id}`}
                  aria-current={active ? "page" : undefined}
                  disabled={panelBusy}
                  onClick={() => {
                    setSection(item.id);
                    onSectionChange?.(item.id);
                  }}
                  className={`flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-[13.5px] transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                    active
                      ? "bg-muted text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Icon className="size-4 shrink-0" strokeWidth={1.75} />
                  <span className="whitespace-nowrap">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="flex items-start justify-between gap-4 px-6 pt-6 sm:px-8 sm:pt-7">
              <DialogTitle className="text-2xl font-medium text-foreground">
                {sectionTitle}
              </DialogTitle>
              <DialogClose
                aria-label={closeLabel}
                disabled={panelBusy}
                render={<Button variant="ghost" size="icon-sm" />}
              >
                <XIcon />
              </DialogClose>
            </div>

            <div
              className={`min-h-0 flex-1 ${
                section === "models" || section === "voice"
                  ? "flex flex-col overflow-hidden"
                  : "rk-scroll overflow-y-auto overscroll-contain px-6 pb-6 pt-5 sm:px-8 sm:pb-8"
              }`}
            >
              {section === "general" ? (
                <GeneralSettingsPanels
                  connectionsOpen={connectionsOpen}
                  email={email}
                  name={name}
                  isDeploymentOwner={isDeploymentOwner}
                  staff={Boolean(usage?.canViewInternalCosts)}
                />
              ) : null}
              {section === "ai-data" ? <AiDataSettingsPanel onRevoked={onDraftRevoked} /> : null}
              {section === "memory" ? <SpaceMemorySection /> : null}
              {section === "skills" ? (
                <AgentSkills personalOnly onSkillsChange={onSkillsChange} />
              ) : null}
              {section === "usage" ? (
                <UsageSettingsPanel usage={usage} panelRef={usageRef} onChanged={onUsageOpen} />
              ) : null}
              {section === "internal-costs" && usage?.canViewInternalCosts ? (
                <InternalCostsSettingsPanel />
              ) : null}
              {section === "work-metrics" && usage?.canViewInternalCosts ? (
                <WorkMetricsSettingsPanel />
              ) : null}
              {section === "feedback" && usage?.canViewInternalCosts ? (
                <FeedbackSettingsPanel />
              ) : null}
              {section === "computer" && showComputer ? (
                <ComputerSettingsPanel
                  sandboxProvider={sandboxProvider}
                  onSandboxProviderChange={(next) => {
                    onSandboxProviderChange?.(next);
                    holdComputerRecovery();
                  }}
                  onRecoveryDismissed={releaseComputerRecovery}
                />
              ) : null}
              {section === "billing" && billingEnabled ? <BillingSettingsPanel /> : null}
              {section === "updates" ? (
                <UpdatesSettingsPanel isDeploymentOwner={isDeploymentOwner} />
              ) : null}
              {section === "models" ? (
                <ModelSettingsOverlay embedded onClose={requestClose} />
              ) : null}
              {section === "voice" ? (
                <VoiceSettingsOverlay embedded onClose={requestClose} onBusyChange={setVoiceBusy} />
              ) : null}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
