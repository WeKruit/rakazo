import { afterEach, describe, expect, it, vi } from "vitest";
import { deploymentContactKeys } from "./platform-mcp-credential.js";

describe("deployment contact keys", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads ContactOut and LeadMagic only from the deployment environment", () => {
    vi.stubEnv("CONTACTOUT_API_KEY", " contact-key ");
    vi.stubEnv("LEADMAGIC_API_KEY", "");
    expect(deploymentContactKeys()).toEqual({ contactout: "contact-key" });
  });

  it("returns nothing when those deployment keys are absent", () => {
    vi.stubEnv("CONTACTOUT_API_KEY", " ");
    vi.stubEnv("LEADMAGIC_API_KEY", " ");
    expect(deploymentContactKeys()).toEqual({});
  });
});
