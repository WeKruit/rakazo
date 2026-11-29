import { describe, expect, it } from "vitest";
import { isLocalSettingsProcedure, LOCAL_SETTINGS_RPC } from "./local-settings.js";

describe("desktop local settings gate", () => {
  it("allows the owner's model settings and nothing wider", () => {
    expect(isLocalSettingsProcedure(`${LOCAL_SETTINGS_RPC}/models/setDefault`)).toBe(true);
    expect(isLocalSettingsProcedure(`${LOCAL_SETTINGS_RPC}/bots/delete`)).toBe(false);
    expect(isLocalSettingsProcedure("/rpc/models/setDefault")).toBe(false);
  });
});
