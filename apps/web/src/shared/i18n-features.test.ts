// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { bootstrapI18n, i18n, withFeatureMessages } from "./i18n";

const loadFeatures = vi.hoisted(() => vi.fn());
vi.mock("../locales/en/startup.po", () => ({ messages: { base: "Ready" } }));
vi.mock("../locales/en/messages.po", () => loadFeatures());

it("shares the deferred English catalog across concurrent pages and preserves startup messages", async () => {
  await bootstrapI18n();
  expect(loadFeatures).not.toHaveBeenCalled();
  let finish!: () => void;
  loadFeatures.mockImplementation(() => new Promise((resolve) => {
    finish = () => resolve({ messages: { feature: "Settings" } });
  }));
  const rendered = vi.fn();
  const pages = Promise.all([1, 2].map(id => withFeatureMessages(async () => id))).then(rendered);
  await vi.waitFor(() => expect(loadFeatures).toHaveBeenCalledTimes(1));
  expect(rendered).not.toHaveBeenCalled();
  finish();
  await pages;
  expect(rendered).toHaveBeenCalledWith([1, 2]);
  expect(i18n.locale).toBe("en");
  expect(i18n._("base")).toBe("Ready");
  expect(i18n._("feature")).toBe("Settings");
});
