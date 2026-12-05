import { lazyPanel } from "../../components/ErrorBoundary";
import { withFeatureMessages } from "../../lib/i18n";

export const RecruitingAnalyticsPanel = lazyPanel(() =>
  withFeatureMessages(() => import("./RecruitingAnalytics")).then((module) => module.RecruitingAnalytics),
);
