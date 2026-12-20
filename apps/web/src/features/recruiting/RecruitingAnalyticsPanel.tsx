import { lazyPanel } from "../../shared/components/ErrorBoundary";
import { withFeatureMessages } from "../../shared/i18n";

export const RecruitingAnalyticsPanel = lazyPanel(() =>
  withFeatureMessages(() => import("./RecruitingAnalytics")).then((module) => module.RecruitingAnalytics),
);
