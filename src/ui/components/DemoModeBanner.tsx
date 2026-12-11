import React, { useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { modelsForTier, TIERS } from '../../core/device/tiers';
import { useApp } from '../context/AppContext';

interface DemoModeBannerProps {
  /** Whether the host screen is the active tab. Defaults to true. */
  active?: boolean;
  /**
   * Switch to the model tab. Optional so the banner stays usable (and
   * testable) without the App-level tab state; when omitted the CTA is hidden.
   */
  onGoToModels?: () => void;
}

/**
 * Onboarding hint shown while the app is still on the mock engine.
 *
 * It lives above ChatScreen rather than inside it so the Chat screen keeps no
 * knowledge of the model tab; App.tsx owns the tab state and passes
 * `onGoToModels`. The banner is part of the normal layout flow (not absolute,
 * not a Modal), so it never covers or intercepts the composer.
 */
export function DemoModeBanner({ active = true, onGoToModels }: DemoModeBannerProps) {
  const { usingMockEngine, recommendedTier } = useApp();
  // Session-only dismissal: App keeps this component mounted across tab
  // switches (gated by `active`), so the dismissal survives a round-trip to the
  // model tab but resets on app restart.
  const [dismissed, setDismissed] = useState(false);

  if (!active || !usingMockEngine || dismissed) return null;

  // The banner recommends the tier's *foreground* model; `modelsForTier` also
  // includes the shared/background model on Tier 1, so match the foreground id.
  const foregroundId = TIERS[recommendedTier].foreground.id;
  const model = modelsForTier(recommendedTier).find(m => m.id === foregroundId);
  const recommendation = model
    ? `前往「模型」页下载 Tier-${recommendedTier} 推荐的 ${model.label}，完成后会自动切换。`
    : `前往「模型」页下载 Tier-${recommendedTier} 推荐的模型，完成后会自动切换。`;

  return (
    <View style={styles.card}>
      <View style={styles.textBlock}>
        <Text style={styles.title}>演示模式：尚未加载本地模型</Text>
        <Text style={styles.meta}>{recommendation}</Text>
      </View>
      <View style={styles.actions}>
        {onGoToModels && (
          <TouchableOpacity
            style={styles.goBtn}
            onPress={onGoToModels}
            accessibilityRole="button"
            accessibilityLabel="前往模型页"
          >
            <Text style={styles.goText}>前往模型</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          style={styles.dismissBtn}
          onPress={() => setDismissed(true)}
          accessibilityRole="button"
          accessibilityLabel="关闭演示模式提示"
        >
          <Text style={styles.dismissText}>知道了</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginHorizontal: 10,
    marginTop: 8,
    padding: 12,
    borderRadius: 12,
    backgroundColor: '#1c1f26',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#3a3f4d',
  },
  textBlock: { flex: 1, gap: 3 },
  title: { color: '#eee', fontSize: 14, fontWeight: '600' },
  meta: { color: '#9aa0ac', fontSize: 12, lineHeight: 17 },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  goBtn: { backgroundColor: '#3a2f55', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  goText: { color: '#e8c3ff', fontSize: 13, fontWeight: '600' },
  dismissBtn: { paddingVertical: 8, paddingHorizontal: 8 },
  dismissText: { color: '#888', fontSize: 13 },
});
