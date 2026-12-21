import { textDirectionForLocale } from "@rakazo/core";

export function applyUiDirection(locale = "en") {
  const direction = textDirectionForLocale(locale);
  document.documentElement.dir = direction;
  document.documentElement.lang = locale;
  return direction;
}
