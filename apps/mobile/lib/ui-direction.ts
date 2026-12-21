import { reloadAppAsync } from "expo";
import { I18nManager, Platform } from "react-native";

let directionReloadScheduled = false;

/** Keep the English shell left-to-right even on devices whose system language is RTL. */
export function applyMobileUiDirection() {
  I18nManager.allowRTL(false);
  if (!I18nManager.isRTL) return;

  I18nManager.forceRTL(false);
  if (!directionReloadScheduled && Platform.OS !== "web") {
    directionReloadScheduled = true;
    queueMicrotask(() => {
      void reloadAppAsync("ui-direction").catch(() => {
        directionReloadScheduled = false;
      });
    });
  }
}
