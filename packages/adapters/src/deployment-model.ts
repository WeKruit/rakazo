import { getEnvApiKey } from "@earendil-works/pi-ai/compat";

export const DEFAULT_OPENROUTER_MODEL_ID = "openai/gpt-6-luna";

/** Use the same deployment identity for the SDK, approval recovery, and both consent disclosures. */
export const RECRUITING_CLAUDE_MODEL = {
  id: process.env.RAKAZO_RECRUITING_CLAUDE_MODEL?.trim() || "claude-opus-5-5",
  provider: "anthropic",
  acceptsImages: true,
} as const;

/**
 * What Pi reports for a provider that authenticates from the host instead of a key: an AWS
 * profile or task role for Amazon Bedrock, Application Default Credentials for Vertex.
 */
const HOST_CREDENTIALS = "<authenticated>";

/** What a provider's host credentials are, for telling a user what a deployment runs on. */
const HOST_CREDENTIAL_SOURCES: Record<string, string> = {
  "amazon-bedrock": "AWS IAM",
  "google-vertex": "Google Cloud",
};

/** The kind of host credentials a provider authenticates with, e.g. "AWS IAM". */
export function hostCredentialSource(provider: string): string {
  return HOST_CREDENTIAL_SOURCES[provider] ?? "host";
}

/**
 * The deployment-wide model default: which provider a run falls back to when no user
 * credential applies, and the key for that provider.
 *
 * Keyless host authentication requires explicit opt-in and a model id. Bedrock resolves
 * its credential chain (including instance roles) at request time; other providers must
 * report host credentials in the process environment. Host credentials never become `key`.
 *
 * Vendor env names and model ids live here, in the adapter layer, not in core.
 */
/**
 * The deployment's own key for one vendor, whichever provider is the default. A row per
 * provider that ships a deployment key: another adds a row here, not a branch at each call
 * site, and an unknown provider gets no key rather than another vendor's.
 */
export function deploymentProviderKey(
  provider: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const keys: Record<string, string | undefined> = {
    openai: env.OPENAI_API_KEY,
    openrouter: env.OPENROUTER_API_KEY,
    anthropic: env.ANTHROPIC_API_KEY,
  };
  return keys[provider];
}

export function resolveDeploymentModel(env: NodeJS.ProcessEnv = process.env) {
  const provider = env.PI_DEFAULT_PROVIDER?.trim() || "openrouter";
  const models: Record<string, string> = {
    openai: "gpt-6-luna",
    openrouter: DEFAULT_OPENROUTER_MODEL_ID,
    anthropic: "claude-sonnet-5",
  };
  const explicitModel = env.PI_DEFAULT_MODEL?.trim();
  const key = deploymentProviderKey(provider, env);
  const hostCredentials =
    !key &&
    Boolean(explicitModel) &&
    env.PI_DEFAULT_CREDENTIALS?.trim() === "host" &&
    // Bedrock also resolves EC2 instance roles through IMDS at request time.
    (provider === "amazon-bedrock" || getEnvApiKey(provider) === HOST_CREDENTIALS);
  return {
    provider,
    model: explicitModel || models[provider] || models.openrouter!,
    key,
    configured: Boolean(key) || hostCredentials,
    hostCredentials,
  };
}
