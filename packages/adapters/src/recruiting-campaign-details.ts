import type { RecruitingCampaignDetails } from "@rakazo/contracts";
import { daysBeforeSteps } from "./instantly-step-delays.js";

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const text = (value: unknown) => (typeof value === "string" ? value : null);
const entries = <T>(value: unknown, project: (value: Record<string, unknown>, index: number) => T) =>
  Array.isArray(value)
    ? value.map((item, index) => {
        const object = record(item);
        return object ? project(object, index) : null;
      })
    : null;

/** Shapes already written by Instantly campaignBody; no guesses about missing provider fields. */
export function campaignObservedDetails(
  campaign: Record<string, unknown>,
): RecruitingCampaignDetails {
  return {
    schedules: entries(record(campaign.campaign_schedule)?.schedules, (schedule) => {
      const timing = record(schedule.timing);
      const days = record(schedule.days);
      return {
        name: text(schedule.name),
        from: text(timing?.from),
        to: text(timing?.to),
        timezone: text(schedule.timezone),
        days:
          days &&
          Object.entries(days).every(
            ([key, value]) => /^[0-6]$/.test(key) && typeof value === "boolean",
          )
            ? (days as Record<string, boolean>)
            : null,
      };
    }),
    sequences: entries(campaign.sequences, (sequence) => {
      const steps = Array.isArray(sequence.steps) ? (sequence.steps as { delay?: unknown }[]) : [];
      const waits = daysBeforeSteps(steps);
      return {
      steps: entries(sequence.steps, (step, index) => ({
        type: text(step.type),
        // Days after the email before this one (the provider keeps it on the step before).
        delay: index ? waits[index]! : null,
        delayUnit: index ? text((steps[index - 1] as Record<string, unknown>)?.delay_unit) ?? "days" : null,
        variants: entries(step.variants, (variant) => ({
          subject: text(variant.subject),
          body: text(variant.body),
        })),
      })),
      };
    }),
  };
}
