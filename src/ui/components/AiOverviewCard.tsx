import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  View
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { FeedItem } from '../../core/domain/types';
import { AiOverviewBriefing, AiOverviewService } from '../../core/news/aiOverviewService';
import { ThemeColors, radius, spacing, typography } from '../theme';

export interface AiOverviewCardProps {
  items: FeedItem[];
  colors: ThemeColors;
  onOpenUrl: (url: string) => void;
}

/**
 * Calm, collapsible editorial briefing card for `c/acceleration` ("Aktuell in Frontier AI").
 * Collapsed by default on mount to guarantee zero scroll jump and zero unprompted network calls.
 */
export const AiOverviewCard: React.FC<AiOverviewCardProps> = ({
  items,
  colors,
  onOpenUrl
}) => {
  const [isExpanded, setIsExpanded] = useState<boolean>(false);
  const [briefing, setBriefing] = useState<AiOverviewBriefing | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const loadOverview = useCallback(
    async (forceRefresh: boolean) => {
      setIsLoading(true);
      setErrorMessage(null);
      try {
        const result = await AiOverviewService.getOverview(items, { forceRefresh });
        if (!isMountedRef.current) return;
        setBriefing(result);
      } catch {
        if (!isMountedRef.current) return;
        setErrorMessage('Der Überblick konnte gerade nicht geladen werden.');
      } finally {
        if (isMountedRef.current) {
          setIsLoading(false);
        }
      }
    },
    [items]
  );

  const handleToggle = () => {
    const nextExpanded = !isExpanded;
    setIsExpanded(nextExpanded);
    if (nextExpanded && !briefing && !isLoading) {
      void loadOverview(false);
    }
  };

  const handleRefresh = () => {
    if (isLoading) return;
    void loadOverview(true);
  };

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.surface,
          borderColor: isExpanded ? colors.accent : colors.borderSubtle
        }
      ]}
    >
      <TouchableOpacity
        activeOpacity={0.82}
        onPress={handleToggle}
        style={styles.headerRow}
        accessibilityRole="button"
        accessibilityState={{ expanded: isExpanded }}
        accessibilityLabel="Aktuell in Frontier AI · 24-Stunden-Überblick"
      >
        <View style={styles.headerLeft}>
          <Ionicons
            name="compass-outline"
            size={16}
            color={colors.accent}
            style={{ marginRight: 8, flexShrink: 0 }}
          />
          <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={1}>
            Aktuell in Frontier AI
          </Text>
          <View
            style={[
              styles.periodPill,
              { backgroundColor: colors.accentSubtle, borderColor: colors.borderSubtle }
            ]}
          >
            <Text style={[styles.periodPillText, { color: colors.accent }]} numberOfLines={1}>
              24-Stunden-Überblick
            </Text>
          </View>
        </View>

        <Ionicons
          name={isExpanded ? 'chevron-up' : 'chevron-down'}
          size={16}
          color={colors.textMuted}
          style={{ marginLeft: 8, flexShrink: 0 }}
        />
      </TouchableOpacity>

      {isExpanded && (
        <View style={[styles.expandedBody, { borderTopColor: colors.borderSubtle }]}>
          <View style={styles.metaToolbar}>
            <Text style={[styles.metaStatusText, { color: colors.textMuted }]} numberOfLines={1}>
              {briefing
                ? briefing.isAiGenerated
                  ? `Quellenbasierte Einordnung${briefing.cached ? ' · Zwischengespeichert' : ''}`
                  : `Ausgewählte Meldungen${briefing.cached ? ' · Zwischengespeichert' : ''}`
                : 'Ruhige Zusammenfassung aktueller Entwicklungen'}
            </Text>

            <TouchableOpacity
              activeOpacity={0.8}
              onPress={handleRefresh}
              disabled={isLoading}
              style={[
                styles.refreshBtn,
                {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.borderSubtle,
                  opacity: isLoading ? 0.6 : 1
                }
              ]}
              accessibilityRole="button"
              accessibilityLabel="Überblick aktualisieren"
            >
              <Ionicons
                name="refresh-outline"
                size={12}
                color={colors.textSecondary}
                style={{ marginRight: 4 }}
              />
              <Text style={[styles.refreshBtnText, { color: colors.textSecondary }]}>
                Aktualisieren
              </Text>
            </TouchableOpacity>
          </View>

          {isLoading && !briefing ? (
            <View style={styles.loadingRow}>
              <ActivityIndicator size="small" color={colors.accent} style={{ marginRight: 8 }} />
              <Text style={[styles.loadingText, { color: colors.textSecondary }]}>
                Entwicklungen werden ruhig eingeordnet…
              </Text>
            </View>
          ) : errorMessage && !briefing ? (
            <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
              {errorMessage}
            </Text>
          ) : briefing && briefing.items.length > 0 ? (
            <View style={styles.pointsList}>
              {briefing.items.slice(0, 3).map((pt, idx) => (
                <View
                  key={`ai-overview-pt-${idx}`}
                  style={[
                    styles.pointCard,
                    idx > 0 && { borderTopWidth: 1, borderTopColor: colors.borderSubtle, paddingTop: spacing.md }
                  ]}
                >
                  <Text style={[styles.pointHeadline, { color: colors.textPrimary }]}>
                    {pt.headline}
                  </Text>
                  <Text style={[styles.pointSummary, { color: colors.textSecondary }]}>
                    {pt.summary}
                  </Text>
                  <Text style={[styles.pointWhy, { color: colors.textSecondary }]}>
                    {pt.whyItMatters}
                  </Text>
                  {pt.sourceUrl ? (
                    <TouchableOpacity
                      activeOpacity={0.8}
                      onPress={() => onOpenUrl(pt.sourceUrl)}
                      style={styles.sourceLinkBtn}
                      accessibilityRole="link"
                      accessibilityLabel={`Quelle öffnen: ${pt.sourceTitle}`}
                    >
                      <Ionicons
                        name="open-outline"
                        size={12}
                        color={colors.accent}
                        style={{ marginRight: 4 }}
                      />
                      <Text style={[styles.sourceLinkText, { color: colors.accent }]} numberOfLines={1}>
                        {pt.sourceTitle}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <Text style={[styles.sourcePlainText, { color: colors.textMuted }]} numberOfLines={1}>
                      {pt.sourceTitle}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          ) : (
            <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
              Derzeit liegen keine aktuellen Einträge für den Überblick vor.
            </Text>
          )}
        </View>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    borderRadius: radius.lg,
    borderWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    marginBottom: spacing.md
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    flex: 1,
    gap: 8
  },
  title: {
    fontFamily: typography.fontFamilies.serif,
    fontSize: 16,
    fontWeight: '700',
    flexShrink: 1
  },
  periodPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: 0.5
  },
  periodPillText: {
    fontSize: 11,
    fontWeight: '700'
  },
  expandedBody: {
    marginTop: spacing.md,
    paddingTop: spacing.md,
    borderTopWidth: 1,
    gap: spacing.md
  },
  metaToolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8
  },
  metaStatusText: {
    fontSize: 11.5,
    flex: 1
  },
  refreshBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 0.5,
    flexShrink: 0
  },
  refreshBtnText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.sm
  },
  loadingText: {
    fontSize: 13
  },
  emptyText: {
    fontSize: 13,
    lineHeight: 19
  },
  pointsList: {
    gap: spacing.md
  },
  pointCard: {
    gap: 5
  },
  pointHeadline: {
    fontFamily: typography.fontFamilies.serif,
    fontSize: 15.5,
    lineHeight: 22,
    fontWeight: '700'
  },
  pointSummary: {
    fontSize: 13.5,
    lineHeight: 20
  },
  pointWhy: {
    fontSize: 13,
    lineHeight: 19,
    fontStyle: 'italic'
  },
  sourceLinkBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    marginTop: 2
  },
  sourceLinkText: {
    fontSize: 12,
    fontWeight: '600'
  },
  sourcePlainText: {
    fontSize: 12,
    fontWeight: '500'
  }
});
