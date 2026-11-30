import { describe, expect, it } from "vitest";
import {
  deploymentAutoReviewDefault,
  isAutoReviewCheckerConfigured,
  redactToolArgsForReview,
  resolveAutoReviewChecker,
  resolveAutoReviewProviderKind,
} from "./auto-review.js";

describe("resolveAutoReviewChecker", () => {
  it("prefers explicit env overrides", () => {
    expect(
      resolveAutoReviewChecker({
        RAKAZO_AUTO_REVIEW_PROVIDER: "openrouter",
        RAKAZO_AUTO_REVIEW_MODEL: "cheap/fast",
        RAKAZO_LOCAL_MODELS: "local-a",
        PI_DEFAULT_MODEL: "other",
      }),
    ).toEqual({ provider: "openrouter", model: "cheap/fast" });
  });

  it("prefers local models when configured", () => {
    expect(
      resolveAutoReviewChecker({
        RAKAZO_LOCAL_MODELS: " llama-local , other ",
        PI_DEFAULT_PROVIDER: "openrouter",
        PI_DEFAULT_MODEL: "deepseek/deepseek-v4-flash-0731",
      }),
    ).toEqual({ provider: "local", model: "llama-local" });
  });

  it("falls back to deployment defaults", () => {
    expect(
      resolveAutoReviewChecker({
        PI_DEFAULT_PROVIDER: "openrouter",
        PI_DEFAULT_MODEL: "deepseek/deepseek-v4-flash-0731",
      }),
    ).toEqual({ provider: "openrouter", model: "deepseek/deepseek-v4-flash-0731" });
  });

  it("selects Jev when the provider is jev and a TypeSafe key is present", () => {
    expect(
      resolveAutoReviewChecker({
        RAKAZO_AUTO_REVIEW_PROVIDER: "jev",
        TYPESAFE_API_KEY: "ts-key",
        PI_DEFAULT_PROVIDER: "openrouter",
        PI_DEFAULT_MODEL: "cheap/fast",
      }),
    ).toEqual({ provider: "jev", model: "jev-latest" });
    expect(
      resolveAutoReviewChecker({
        RAKAZO_AUTO_REVIEW_PROVIDER: "jev",
        RAKAZO_AUTO_REVIEW_MODEL: "jev-custom",
        TYPESAFE_API_KEY: "ts-key",
      }),
    ).toEqual({ provider: "jev", model: "jev-custom" });
  });

  it("falls back to the LLM checker when Jev is selected without a key", () => {
    expect(
      resolveAutoReviewChecker({
        RAKAZO_AUTO_REVIEW_PROVIDER: "jev",
        PI_DEFAULT_PROVIDER: "openrouter",
        PI_DEFAULT_MODEL: "cheap/fast",
      }),
    ).toEqual({ provider: "openrouter", model: "cheap/fast" });
  });
});

describe("resolveAutoReviewProviderKind", () => {
  it("uses Jev only when a TypeSafe key is present", () => {
    expect(resolveAutoReviewProviderKind({ RAKAZO_AUTO_REVIEW_PROVIDER: "jev" })).toBe("llm");
    expect(
      resolveAutoReviewProviderKind({
        RAKAZO_AUTO_REVIEW_PROVIDER: "jev",
        TYPESAFE_API_KEY: "ts-key",
      }),
    ).toBe("jev");
    expect(resolveAutoReviewProviderKind({ RAKAZO_AUTO_REVIEW_PROVIDER: "openrouter" })).toBe(
      "llm",
    );
    expect(
      resolveAutoReviewProviderKind({
        RAKAZO_AUTO_REVIEW_PROVIDER: "scripted",
        AGENT_RUNTIME: "scripted",
      }),
    ).toBe("scripted");
    expect(resolveAutoReviewProviderKind({ RAKAZO_AUTO_REVIEW_PROVIDER: "scripted" })).toBe("llm");
  });
});

describe("isAutoReviewCheckerConfigured", () => {
  it("requires a runnable checker", () => {
    expect(
      isAutoReviewCheckerConfigured({
        env: { PI_DEFAULT_PROVIDER: "openrouter", PI_DEFAULT_MODEL: "x" },
      }),
    ).toBe(false);
    expect(
      isAutoReviewCheckerConfigured({
        env: {
          PI_DEFAULT_PROVIDER: "openrouter",
          PI_DEFAULT_MODEL: "x",
          OPENROUTER_API_KEY: "or-key",
        },
      }),
    ).toBe(true);
    expect(
      isAutoReviewCheckerConfigured({
        env: { RAKAZO_LOCAL_MODELS: "local-1" },
      }),
    ).toBe(true);
    expect(
      isAutoReviewCheckerConfigured({
        env: { PI_DEFAULT_PROVIDER: "openrouter", PI_DEFAULT_MODEL: "x" },
        hasUserCredentialForProvider: (provider) => provider === "openrouter",
      }),
    ).toBe(true);
    expect(
      isAutoReviewCheckerConfigured({
        env: { RAKAZO_AUTO_REVIEW_PROVIDER: "jev", TYPESAFE_API_KEY: "ts-key" },
      }),
    ).toBe(true);
    expect(
      isAutoReviewCheckerConfigured({
        env: {
          RAKAZO_AUTO_REVIEW_PROVIDER: "jev",
          PI_DEFAULT_PROVIDER: "openrouter",
          PI_DEFAULT_MODEL: "x",
        },
      }),
    ).toBe(false);
    expect(
      isAutoReviewCheckerConfigured({
        env: { RAKAZO_AUTO_REVIEW_PROVIDER: "scripted", AGENT_RUNTIME: "scripted" },
      }),
    ).toBe(true);
    expect(
      isAutoReviewCheckerConfigured({
        env: { RAKAZO_AUTO_REVIEW_PROVIDER: "scripted" },
      }),
    ).toBe(false);
  });
});

describe("deploymentAutoReviewDefault", () => {
  it("defaults off", () => {
    expect(deploymentAutoReviewDefault({})).toBe(false);
    expect(deploymentAutoReviewDefault({ RAKAZO_AUTO_REVIEW: "1" })).toBe(true);
    expect(deploymentAutoReviewDefault({ RAKAZO_AUTO_REVIEW: "true" })).toBe(true);
  });
});

describe("redactToolArgsForReview", () => {
  it("redacts secret-looking fields and values", () => {
    expect(
      redactToolArgsForReview({ to: "a@b.test", apiKey: "secret", body: "token-secret hello" }, [
        "token-secret",
      ]),
    ).toEqual({
      to: "a@b.test",
      apiKey: "[redacted]",
      body: "[redacted] hello",
    });
  });

  it("redacts sensitive keys recursively before sending args to the checker", () => {
    expect(
      redactToolArgsForReview(
        {
          credential: "top-level-credential",
          config: {
            label: "keep me",
            password: "nested-password",
            accounts: [{ token: "nested-token", name: "primary" }],
          },
        },
        [],
      ),
    ).toEqual({
      credential: "[redacted]",
      config: {
        label: "keep me",
        password: "[redacted]",
        accounts: [{ token: "[redacted]", name: "primary" }],
      },
    });
  });

  it("redacts known secrets used as property names", () => {
    expect(
      redactToolArgsForReview(
        {
          "sk-live-123": "keep the top-level value",
          metadata: {
            "key-live-456": "keep the nested value",
          },
        },
        ["sk-live-123", "key-live-456"],
      ),
    ).toEqual({
      "[redacted]": "keep the top-level value",
      metadata: {
        "[redacted]": "keep the nested value",
      },
    });
  });
});
