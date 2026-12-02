import type { PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";

/** The Lucide icon of the pill, the panel and the settings. */
export const ICON = "Pin";

/**
 * The pin icon with a small dot at its top right: the pill wears it while the board has something new (contract
 * section 7). The SDK pill has no badge, so the dot is part of the icon.
 */
export function PinWithDot({ size, color, theme }: PluginButtonIconProps) {
  const dot = Math.max(5, Math.round(size * 0.4));
  return (
    <View style={{ width: size, height: size }}>
      <Icon name={ICON} size={size} color={color} />
      <View
        accessibilityElementsHidden
        importantForAccessibility="no"
        style={{
          position: "absolute",
          top: -dot / 4,
          right: -dot / 4,
          width: dot,
          height: dot,
          borderRadius: dot / 2,
          backgroundColor: theme.colors.accent,
        }}
      />
    </View>
  );
}
