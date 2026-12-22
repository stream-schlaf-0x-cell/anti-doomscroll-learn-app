import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { FeedItem, TOPIC_METADATA, TOPIC_SPACE_MAP, TopicTag } from '../../core/domain/types';
import {
  selectDiverseCalibrationCards,
  TasteCalibrationDecision,
  TasteCalibrationVerdict
} from '../../core/recommendations/tasteCalibrationSelector';
import { radius, spacing, ThemeColors, typography } from '../theme';

export { selectDiverseCalibrationCards };
export type { TasteCalibrationDecision, TasteCalibrationVerdict };

export interface TasteCalibrationModalProps {
  visible: boolean;
  candidates: FeedItem[];
  colors: ThemeColors;
  onClose: () => void;
  onComplete: (decisions: TasteCalibrationDecision[]) => Promise<void>;
}

export const TasteCalibrationModal: React.FC<TasteCalibrationModalProps> = ({
  visible,
  candidates,
  colors,
  onClose,
  onComplete
}) => {
  const cards = useMemo(() => selectDiverseCalibrationCards(candidates, 10), [candidates]);
  const [index, setIndex] = useState<number>(0);
  const [decisions, setDecisions] = useState<TasteCalibrationDecision[]>([]);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [summaryMode, setSummaryMode] = useState<boolean>(false);

  useEffect(() => {
    if (visible) {
      setIndex(0);
      setDecisions([]);
      setIsApplying(false);
      setSummaryMode(false);
    }
  }, [visible]);

  const currentCard = cards[index] || null;
  const likedItems = useMemo(
    () => decisions.filter(d => d.verdict === 'like').map(d => d.item),
    [decisions]
  );
  const dislikedItems = useMemo(
    () => decisions.filter(d => d.verdict === 'dislike').map(d => d.item),
    [decisions]
  );

  const finalizeDecisions = async (finalDecisions: TasteCalibrationDecision[]) => {
    setIsApplying(true);
    try {
      await onComplete(finalDecisions);
      setSummaryMode(true);
    } finally {
      setIsApplying(false);
    }
  };

  const handleVerdict = (verdict: TasteCalibrationVerdict) => {
    if (!currentCard || isApplying) return;
    const nextDecisions = [...decisions, { item: currentCard, verdict }];
    setDecisions(nextDecisions);
    if (index + 1 >= cards.length) {
      void finalizeDecisions(nextDecisions);
    } else {
      setIndex(index + 1);
    }
  };

  const ratedCount = likedItems.length + dislikedItems.length;
  const topLikedLabels = useMemo(() => {
    const counts = new Map<TopicTag, number>();
    for (const it of likedItems) {
      counts.set(it.primaryTopic, (counts.get(it.primaryTopic) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([tag]) => TOPIC_METADATA[tag]?.label || tag);
  }, [likedItems]);

  const topDislikedLabels = useMemo(() => {
    const counts = new Map<TopicTag, number>();
    for (const it of dislikedItems) {
      counts.set(it.primaryTopic, (counts.get(it.primaryTopic) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([tag]) => TOPIC_METADATA[tag]?.label || tag);
  }, [dislikedItems]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={() => !isApplying && onClose()}
    >
      <View style={styles.overlay}>
        <Pressable
          accessibilityLabel="Geschmacks-Check schließen"
          onPress={() => !isApplying && onClose()}
          style={StyleSheet.absoluteFill}
        />
        <View
          style={[
            styles.card,
            { backgroundColor: colors.surface, borderColor: colors.borderSubtle }
          ]}
          onStartShouldSetResponder={() => true}
          // @ts-ignore - web click propagation guard
          onClick={(e: any) => {
            if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
          }}
        >
          <View style={styles.header}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Ionicons name="sparkles-outline" size={18} color={colors.accent} />
              <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>
                60-Sekunden-Geschmacks-Check
              </Text>
            </View>
            <TouchableOpacity
              onPress={onClose}
              disabled={isApplying}
              accessibilityRole="button"
              accessibilityLabel="Schließen"
            >
              <Ionicons name="close" size={20} color={colors.textMuted} />
            </TouchableOpacity>
          </View>

          {summaryMode ? (
            <View style={{ paddingVertical: spacing.sm }}>
              <View style={[styles.summaryBanner, { backgroundColor: colors.accentSubtle, borderColor: colors.accent }]}>
                <Ionicons name="checkmark-circle" size={20} color={colors.accent} style={{ marginRight: 8 }} />
                <Text style={[styles.summaryBannerText, { color: colors.textPrimary }]}>
                  Profil geschärft ({likedItems.length}× spannend, {dislikedItems.length}× weniger davon)
                </Text>
              </View>

              {topLikedLabels.length > 0 && (
                <Text style={[styles.summaryDetail, { color: colors.textSecondary }]}>
                  <Text style={{ fontWeight: '700', color: colors.textPrimary }}>Mehr davon: </Text>
                  {topLikedLabels.join(' · ')}
                </Text>
              )}

              {topDislikedLabels.length > 0 && (
                <Text style={[styles.summaryDetail, { color: colors.textSecondary }]}>
                  <Text style={{ fontWeight: '700', color: colors.textPrimary }}>Gedämpft: </Text>
                  {topDislikedLabels.join(' · ')}
                </Text>
              )}

              <Text style={[styles.summaryHint, { color: colors.textMuted }]}>
                Dein Feed wurde sofort neu sortiert — inklusive Raum für neue, überraschende Entdeckungen außerhalb deiner Bubble.
              </Text>

              <TouchableOpacity
                onPress={onClose}
                style={[styles.primaryBtn, { backgroundColor: colors.accent, marginTop: spacing.md }]}
                accessibilityRole="button"
                accessibilityLabel="Zurück zu Einstellungen"
              >
                <Text style={styles.primaryBtnText}>Fertig</Text>
              </TouchableOpacity>
            </View>
          ) : cards.length === 0 || !currentCard ? (
            <View style={{ paddingVertical: spacing.md }}>
              <Text style={{ color: colors.textSecondary, fontSize: typography.sizes.bodySmall, lineHeight: 20 }}>
                Aktuell sind nicht genug unterschiedliche Beiträge im Reservoir geladen. Öffne zuerst den Stream, damit Karten bereitstehen.
              </Text>
              <TouchableOpacity
                onPress={onClose}
                style={[styles.primaryBtn, { backgroundColor: colors.accent, marginTop: spacing.md }]}
              >
                <Text style={styles.primaryBtnText}>Schließen</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <>
              <View style={styles.progressRow}>
                <Text style={[styles.progressText, { color: colors.textMuted }]}>
                  Karte {index + 1} von {cards.length}
                </Text>
                {ratedCount >= 3 && (
                  <TouchableOpacity
                    onPress={() => void finalizeDecisions(decisions)}
                    disabled={isApplying}
                    accessibilityRole="button"
                  >
                    <Text style={{ fontSize: 12, fontWeight: '700', color: colors.accent }}>
                      Jetzt übernehmen ({ratedCount})
                    </Text>
                  </TouchableOpacity>
                )}
              </View>

              <View style={[styles.progressTrack, { backgroundColor: colors.surfaceSecondary }]}>
                <View
                  style={[
                    styles.progressFill,
                    {
                      backgroundColor: colors.accent,
                      width: `${Math.round(((index + 1) / cards.length) * 100)}%`
                    }
                  ]}
                />
              </View>

              <ScrollView style={styles.previewScroll} showsVerticalScrollIndicator={false}>
                <View style={styles.metaRow}>
                  <View style={[styles.badge, { backgroundColor: colors.accentSubtle }]}>
                    <Text style={[styles.badgeText, { color: colors.accent }]}>
                      {currentCard.space || TOPIC_SPACE_MAP[currentCard.primaryTopic]?.space || 'c/serendipity'}
                    </Text>
                  </View>
                  <Text style={[styles.publisherText, { color: colors.textMuted }]} numberOfLines={1}>
                    {currentCard.sourceReferences?.[0]?.publisher || currentCard.sourceDomain || 'Verifizierte Quelle'}
                  </Text>
                </View>

                <Text style={[styles.cardTitle, { color: colors.textPrimary }]}>
                  {currentCard.title}
                </Text>

                <Text style={[styles.cardExcerpt, { color: colors.textSecondary }]} numberOfLines={5}>
                  {(currentCard.feedText || currentCard.subtitle || currentCard.body || '').trim()}
                </Text>

                {currentCard.externalCommunityScore && currentCard.externalCommunityScore.points >= 50 && (
                  <View style={[styles.communityPill, { backgroundColor: colors.surfaceSecondary }]}>
                    <Ionicons name="flame-outline" size={13} color={colors.accent} style={{ marginRight: 5 }} />
                    <Text style={{ fontSize: 11, fontWeight: '600', color: colors.textSecondary }}>
                      {currentCard.externalCommunityScore.platform} · {currentCard.externalCommunityScore.points} Punkte
                    </Text>
                  </View>
                )}
              </ScrollView>

              <View style={styles.actionRow}>
                <TouchableOpacity
                  onPress={() => handleVerdict('dislike')}
                  disabled={isApplying}
                  style={[
                    styles.verdictBtn,
                    { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Langweilt mich"
                >
                  <Ionicons name="thumbs-down-outline" size={16} color={colors.textSecondary} />
                  <Text style={[styles.verdictText, { color: colors.textSecondary }]}>Langweilt mich</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleVerdict('skip')}
                  disabled={isApplying}
                  style={[
                    styles.verdictBtn,
                    { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle, flex: 0.75 }
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Weiter"
                >
                  <Ionicons name="play-skip-forward-outline" size={16} color={colors.textMuted} />
                  <Text style={[styles.verdictText, { color: colors.textMuted }]}>Weiter</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => handleVerdict('like')}
                  disabled={isApplying}
                  style={[styles.verdictBtn, { backgroundColor: colors.accent, borderColor: colors.accent }]}
                  accessibilityRole="button"
                  accessibilityLabel="Spannend"
                >
                  <Ionicons name="sparkles" size={16} color="#FFFFFF" />
                  <Text style={[styles.verdictText, { color: '#FFFFFF' }]}>Spannend</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: 'rgba(6, 10, 20, 0.72)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: spacing.md
  },
  card: {
    width: '100%',
    maxWidth: 480,
    maxHeight: Platform.OS === 'web' ? '85%' : '82%',
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.md
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm
  },
  headerTitle: {
    fontSize: typography.sizes.body,
    fontWeight: '700'
  },
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6
  },
  progressText: {
    fontSize: 12,
    fontWeight: '600'
  },
  progressTrack: {
    height: 4,
    borderRadius: 99,
    overflow: 'hidden',
    marginBottom: spacing.md
  },
  progressFill: {
    height: '100%',
    borderRadius: 99
  },
  previewScroll: {
    maxHeight: 280,
    marginBottom: spacing.md
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 8
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700'
  },
  publisherText: {
    fontSize: 12,
    flex: 1
  },
  cardTitle: {
    fontSize: typography.sizes.title2,
    fontWeight: '700',
    lineHeight: 24,
    marginBottom: 8
  },
  cardExcerpt: {
    fontSize: typography.sizes.bodySmall,
    lineHeight: 20
  },
  communityPill: {
    marginTop: 10,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: radius.pill
  },
  actionRow: {
    flexDirection: 'row',
    gap: 8
  },
  verdictBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingVertical: 11,
    paddingHorizontal: 8,
    borderRadius: radius.md,
    borderWidth: 1
  },
  verdictText: {
    fontSize: 12,
    fontWeight: '700'
  },
  summaryBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    marginBottom: spacing.sm
  },
  summaryBannerText: {
    fontSize: 13,
    fontWeight: '700',
    flex: 1
  },
  summaryDetail: {
    fontSize: typography.sizes.bodySmall,
    lineHeight: 20,
    marginTop: 6
  },
  summaryHint: {
    fontSize: typography.sizes.micro,
    lineHeight: 18,
    marginTop: 10
  },
  primaryBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 11,
    borderRadius: radius.md
  },
  primaryBtnText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700'
  }
});
