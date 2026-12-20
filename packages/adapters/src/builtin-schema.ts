import type { ConnectorTool } from "@rakazo/adapter-kit";
import { botSecretDestinationSchema, SecretAskPurpose } from "@rakazo/contracts";
import { z } from "zod";
import { allowPrivateHttpSecretOrigins } from "./secrets/bot-secrets.js";

let secretAskSurface:
  | {
      description: string;
      inputSchema: ConnectorTool["inputSchema"];
    }
  | undefined;
export function secretAskToolSurface() {
  const allowPrivateHttpOrigins = allowPrivateHttpSecretOrigins();
  secretAskSurface ??= {
    description: `Collect a credential in a masked field. Supply credential to save a named API credential for this bot and user at one ${
      allowPrivateHttpOrigins
        ? "HTTPS origin, or an HTTP origin on a private LAN host"
        : "HTTPS origin"
    }, or connectionId for a one-use connector code. Credential names must start with a lowercase letter and use only lowercase letters, digits, hyphens, or underscores (max 64 characters). For a website login the user wants saved, use auth {type:"login"} with the sign-in page's HTTPS origin; the card asks for a username and password, and browser_act fill_secret types them. For a value this bot's shell commands need, use auth {type:"command"} with no origin; it is exported to them as an environment variable named after the credential in upper case with hyphens as underscores (netbird-setup-key becomes $NETBIRD_SETUP_KEY). Existing named credentials are reused unless replace is true. For 2FA, CAPTCHA, passkeys, or anything else that needs the live desktop, call request_takeover instead.`,
    inputSchema: {
      oneOf: [
        {
          type: "object",
          properties: {
            label: { type: "string" },
            purpose: { type: "string", enum: SecretAskPurpose.options },
            // Input shape, so origin stays optional for a command variable.
            credential: z.toJSONSchema(
              botSecretDestinationSchema({ allowPrivateHttpOrigin: allowPrivateHttpOrigins }),
              { io: "input" },
            ),
            replace: {
              type: "boolean",
              description: "Ask the user to replace an existing credential value.",
            },
          },
          required: ["label", "purpose", "credential"],
          additionalProperties: false,
        },
        {
          type: "object",
          properties: {
            label: { type: "string" },
            purpose: { type: "string", enum: SecretAskPurpose.options },
            connectionId: { type: "string" },
          },
          required: ["label", "purpose", "connectionId"],
          additionalProperties: false,
        },
      ],
    },
  };
  return secretAskSurface;
}

const scheduleCreateProperties = {
  name: { type: "string", description: "Short label shown in Routines." },
  prompt: {
    type: "string",
    description:
      "What to do when the schedule fires, written as the message this conversation will receive then.",
  },
  timezone: { type: "string", description: "IANA timezone (default UTC)." },
};

const scheduleTimingNames = ["cron", "runAt", "delayMinutes"] as const;

/**
 * Model serializers often emit unused optional fields as null or "". Those are
 * not a second timing method; a real value in another method still fails the branch.
 */
const blankScheduleTiming = {
  anyOf: [{ type: "null" }, { type: "string", pattern: "^\\s*$" }],
};

const scheduleTimingSpecs = {
  cron: { type: "string", description: "5-field cron in timezone, for repeating schedules." },
  runAt: { type: "string", description: "ISO datetime for a one-shot schedule." },
  delayMinutes: {
    type: "number",
    description: "Minutes from now for a one-shot schedule.",
  },
};

function scheduleCreateBranch(active: readonly (keyof typeof scheduleTimingSpecs)[]) {
  const activeNames = new Set<string>(active);
  const properties: Record<string, unknown> = { ...scheduleCreateProperties };
  for (const name of scheduleTimingNames) {
    properties[name] = activeNames.has(name) ? scheduleTimingSpecs[name] : blankScheduleTiming;
  }
  return {
    type: "object",
    properties,
    required: ["name", "prompt", ...active],
    additionalProperties: false,
  };
}

/** Exactly one timing method. Null or blank leftovers stay valid so callers can ignore them. */
export const scheduleCreateInputSchema = {
  oneOf: [
    scheduleCreateBranch(["cron"]),
    scheduleCreateBranch(["runAt"]),
    scheduleCreateBranch(["delayMinutes"]),
  ],
};
