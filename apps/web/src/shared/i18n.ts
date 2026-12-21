import { i18n } from "@lingui/core";
import { applyUiDirection } from "./apply-ui-direction";

export { i18n };

let startup: Promise<"en"> | undefined;
let features: Promise<void> | undefined;

export function bootstrapI18n(_locale?: "en"): Promise<"en"> {
  return startup ??= import("../locales/en/startup.po")
    .catch(() => ({ messages: {} }))
    .then(({ messages }) => {
      i18n.loadAndActivate({ locale: "en", messages });
      applyUiDirection();
      return "en" as const;
    });
}

/** Load the optional English catalog once, before the lazy component can render. */
export async function withFeatureMessages<T>(load: () => Promise<T>): Promise<T> {
  features ??= Promise.all([bootstrapI18n(), import("../locales/en/messages.po")])
    .then(([, { messages }]) => i18n.load("en", messages))
    .catch((error) => {
      features = undefined;
      throw error;
    });
  const [module] = await Promise.all([load(), features]);
  return module;
}
