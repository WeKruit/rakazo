import {
  htmlLangForLocale,
  resolveSpeechLocale,
  UI_LOCALE_STORAGE_KEY,
  type UiLocale,
} from "./ui-locale";

export function dateLocaleForUi(locale: UiLocale = "en"): string {
  return locale === "en" ? "en-US" : htmlLangForLocale(locale);
}

export function t(message: string, values?: Record<string, string | number>): string {
  if (!values) return message;
  return message.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

export function useI18n(): { locale: UiLocale; t: typeof t } {
  return { locale: "en", t };
}

export function getActiveUiLocale() {
  return "en" as const;
}

let speechLocale: UiLocale = "en";
export function getSpeechLocale() {
  return speechLocale;
}

function readDeviceLanguage(): string | null {
  try {
    const IntlRef = globalThis.Intl;
    return IntlRef?.DateTimeFormat().resolvedOptions().locale || null;
  } catch {
    return null;
  }
}

export async function bootstrapI18n(): Promise<UiLocale> {
  let stored: string | null = null;
  let deviceLanguage: string | null = readDeviceLanguage();
  try {
    const SecureStore = await import("expo-secure-store");
    stored = await SecureStore.getItemAsync(UI_LOCALE_STORAGE_KEY);
  } catch {
    stored = null;
  }
  try {
    const localization = await import("expo-localization");
    const tag = localization.getLocales()[0]?.languageTag;
    if (typeof tag === "string" && tag) deviceLanguage = tag;
  } catch {
    // Keep Intl fallback.
  }
  const envDefault =
    typeof process !== "undefined" && typeof process.env.EXPO_PUBLIC_DEFAULT_UI_LOCALE === "string"
      ? process.env.EXPO_PUBLIC_DEFAULT_UI_LOCALE
      : null;
  speechLocale = resolveSpeechLocale({ stored, envDefault, deviceLanguage });
  try {
    const { applyMobileUiDirection } = await import("./ui-direction");
    applyMobileUiDirection();
  } catch {
    // Tests and some hosts have no native direction APIs.
  }
  return "en";
}
