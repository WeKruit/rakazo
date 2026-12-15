import type { GestureResponderEvent, PressableProps } from "react-native";
import { Pressable } from "react-native";
import { usePendingPress } from "../lib/pending-press";

export type PendingPressableProps = Omit<PressableProps, "onPress"> & {
  /** Return the action's promise: presses are ignored until it settles. */
  onPress?: ((event: GestureResponderEvent) => unknown) | null;
};

/** `Pressable` that runs one action at a time and reports itself busy meanwhile. */
export function PendingPressable({
  onPress,
  disabled,
  accessibilityState,
  ...props
}: PendingPressableProps) {
  const action = usePendingPress(onPress);
  const inactive = Boolean(disabled) || action.pending;
  return (
    <Pressable
      {...props}
      disabled={inactive}
      accessibilityState={
        action.pending ? { ...accessibilityState, disabled: true, busy: true } : accessibilityState
      }
      onPress={action.onPress}
    />
  );
}
