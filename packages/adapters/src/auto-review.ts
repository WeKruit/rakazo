import { redactSecrets } from "@rakazo/core";
import { resolveDeploymentModel } from "./deployment-model.js";
import { LOCAL_PROVIDER_ID } from "./pi-local-provider.js";

const SENSITIVE_REVIEW_ARG_KEY =
  /password|secret|token|api[_-]?key|authorization|cookie|credential/i;

export type AutoReviewChecker = {
  provider: string;
  model: string;
};

export type AutoReviewProviderKind = "llm" | "jev" | "scripted";

export const JEV_AUTO_REVIEW_PROVIDER = "jev";
export const SCRIPTED_AUTO_REVIEW_PROVIDER = "scripted";
export const DEFAULT_JEV_MODEL = "jev-latest";

function envFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name]?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function localModelIds(env: NodeJS.ProcessEnv): string[] {
  return (env.RAKAZO_LOCAL_MODELS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

/** Deployment default for the user toggle when no preference row exists. */
export function deploymentAutoReviewDefault(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag(env, "RAKAZO_AUTO_REVIEW");
}

/** TypeSafe Jev key. Optional; core Auto Review still uses the LLM checker without it. */
export function typesafeApiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.TYPESAFE_API_KEY?.trim();
  return value || undefined;
}

function isVerifierKind(value: string | undefined): value is "jev" | "scripted" {
  const normalized = value?.trim().toLowerCase();
  return normalized === "jev" || normalized === "scripted";
}

/**
 * `RAKAZO_AUTO_REVIEW_PROVIDER=jev` selects TypeSafe Jev when a key is present;
 * otherwise the existing LLM checker. `scripted` is the offline test adapter.
 * Any other value remains the LLM provider id (openrouter, anthropic, …).
 */
export function resolveAutoReviewProviderKind(
  env: NodeJS.ProcessEnv = process.env,
): AutoReviewProviderKind {
  const requested = env.RAKAZO_AUTO_REVIEW_PROVIDER?.trim().toLowerCase();
  if (requested === "jev") return typesafeApiKey(env) ? "jev" : "llm";
  if (requested === "scripted" && env.AGENT_RUNTIME === "scripted") return "scripted";
  return "llm";
}

/**
 * Prefer explicit env overrides, then local models, then PI_DEFAULT_*.
 * Returns null only when there is no model id to try.
 */
export function resolveAutoReviewChecker(
  env: NodeJS.ProcessEnv = process.env,
): AutoReviewChecker | null {
  const kind = resolveAutoReviewProviderKind(env);
  if (kind === "jev") {
    return {
      provider: JEV_AUTO_REVIEW_PROVIDER,
      model: env.RAKAZO_AUTO_REVIEW_MODEL?.trim() || DEFAULT_JEV_MODEL,
    };
  }
  if (kind === "scripted") {
    return { provider: SCRIPTED_AUTO_REVIEW_PROVIDER, model: "scripted" };
  }

  const overrideProvider = env.RAKAZO_AUTO_REVIEW_PROVIDER?.trim();
  const overrideModel = env.RAKAZO_AUTO_REVIEW_MODEL?.trim();
  if (overrideProvider && overrideModel && !isVerifierKind(overrideProvider)) {
    return { provider: overrideProvider, model: overrideModel };
  }

  const localIds = localModelIds(env);
  if (localIds[0]) {
    return { provider: LOCAL_PROVIDER_ID, model: localIds[0]! };
  }

  const deployment = resolveDeploymentModel(env);
  if (!deployment.model) return null;
  return { provider: deployment.provider, model: deployment.model };
}

/**
 * Whether the checker can actually run without a hosted vendor being required for core.
 * Local models count; otherwise the checker provider needs a deployment key or a user key.
 */
export function isAutoReviewCheckerConfigured(input: {
  env?: NodeJS.ProcessEnv;
  hasUserCredentialForProvider?: (provider: string) => boolean;
}): boolean {
  const env = input.env ?? process.env;
  const checker = resolveAutoReviewChecker(env);
  if (!checker) return false;
  if (checker.provider === JEV_AUTO_REVIEW_PROVIDER) return Boolean(typesafeApiKey(env));
  if (checker.provider === SCRIPTED_AUTO_REVIEW_PROVIDER) return true;
  if (checker.provider === LOCAL_PROVIDER_ID) return localModelIds(env).length > 0;

  const deployment = resolveDeploymentModel(env);
  if (checker.provider === deployment.provider && deployment.configured) return true;
  if (env.OPENROUTER_API_KEY?.trim() && checker.provider === "openrouter") return true;
  if (env.ANTHROPIC_API_KEY?.trim() && checker.provider === "anthropic") return true;
  return Boolean(input.hasUserCredentialForProvider?.(checker.provider));
}

export function redactToolArgsForReview(
  args: Record<string, unknown>,
  secrets: string[],
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const redactedKey = redactSecrets(key, secrets);
    if (SENSITIVE_REVIEW_ARG_KEY.test(key)) {
      redacted[redactedKey] = "[redacted]";
      continue;
    }
    if (typeof value === "string") {
      redacted[redactedKey] = redactSecrets(value, secrets);
      continue;
    }
    if (value == null || typeof value === "number" || typeof value === "boolean") {
      redacted[redactedKey] = value;
      continue;
    }
    try {
      const serialized = JSON.stringify(value);
      redacted[redactedKey] =
        serialized === undefined
          ? "[unserializable]"
          : redactNestedReviewValue(JSON.parse(serialized), secrets);
    } catch {
      redacted[redactedKey] = "[unserializable]";
    }
  }
  return redacted;
}

function redactNestedReviewValue(value: unknown, secrets: string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactNestedReviewValue(item, secrets));
  }
  if (value == null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => [
      redactSecrets(key, secrets),
      SENSITIVE_REVIEW_ARG_KEY.test(key)
        ? "[redacted]"
        : redactNestedReviewValue(nestedValue, secrets),
    ]),
  );
}
