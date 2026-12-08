import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { FeedItem, ReadingInteraction, UserProfile } from '../../core/domain/types';
import {
  buildCuriosityBrief,
  loadScoutDirective,
  saveScoutDirective
} from '../../core/scout/geminiScoutService';
import { ThemeColors, radius, spacing, typography } from '../theme';

export interface GeminiScoutCardProps {
  profile: UserProfile;
  savedArticles: FeedItem[];
  interactions: Record<string, ReadingInteraction>;
  scoutItemCount: number;
  isRunningOnDemand: boolean;
  statusMessage?: string | null;
  colors: ThemeColors;
  defaultExpanded?: boolean;
  onRunNow: (customDirective?: string) => void;
  onDirectiveSaved?: (directive: string) => void;
  onResetFilter?: () => void;
}

/**
 * Calm, experimental control & transparency card for the Autonomous Gemini Learning Scout.
 * Zero emojis, zero hype wording, and collapsible without affecting feed scroll anchors.
 */
export const GeminiScoutCard: React.FC<GeminiScoutCardProps> = ({
  profile,
  savedArticles,
  interactions,
  scoutItemCount,
  isRunningOnDemand,
  statusMessage,
  colors,
  defaultExpanded = true,
  onRunNow,
  onDirectiveSaved,
  onResetFilter
}) => {
  const [isExpanded, setIsExpanded] = useState<boolean>(defaultExpanded);
  const [directive, setDirective] = useState<string>('');
  const [savedNotice, setSavedNotice] = useState<boolean>(false);
  const isMountedRef = useRef<boolean>(true);

  useEffect(() => {
    isMountedRef.current = true;
    void loadScoutDirective().then(loaded => {
      if (isMountedRef.current) {
        setDirective(loaded);
      }
    });
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const brief = useMemo(
    () => buildCuriosityBrief(profile, savedArticles, interactions, directive),
    [profile, savedArticles, interactions, directive]
  );

  const handleSaveDirective = useCallback(async () => {
    const cleaned = await saveScoutDirective(directive);
    if (!isMountedRef.current) return;
    setDirective(cleaned);
    setSavedNotice(true);
    onDirectiveSaved?.(cleaned);
    setTimeout(() => {
      if (isMountedRef.current) {
        setSavedNotice(false);
      }
    }, 2400);
  }, [directive, onDirectiveSaved]);

  const handleClearDirective = useCallback(async () => {
    await saveScoutDirective('');
    if (!isMountedRef.current) return;
    setDirective('');
    onDirectiveSaved?.('');
  }, [onDirectiveSaved]);

  const handleRunPress = useCallback(async () => {
    if (isRunningOnDemand) return;
    const cleaned = await saveScoutDirective(directive);
    if (isMountedRef.current) {
      setDirective(cleaned);
    }
    onDirectiveSaved?.(cleaned);
    onRunNow(cleaned);
  }, [directive, isRunningOnDemand, onDirectiveSaved, onRunNow]);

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
        onPress={() => setIsExpanded(prev => !prev)}
        style={styles.headerRow}
        accessibilityRole="button"
        accessibilityState={{ expanded: isExpanded }}
        accessibilityLabel="Autonomer Lern-Scout · Experimentell"
      >
        <View style={styles.headerLeft}>
          <Ionicons
            name="compass-outline"
            size={16}
            color={colors.accent}
            style={{ marginRight: 8, flexShrink: 0 }}
          />
          <Text style={[styles.title, { color: colors.textPrimary }]} numberOfLines={1}>
            Autonomer Lern-Scout
          </Text>
          <View
            style={[
              styles.badgePill,
              { backgroundColor: colors.accentSubtle, borderColor: colors.borderSubtle }
            ]}
          >
            <Text style={[styles.badgePillText, { color: colors.accent }]} numberOfLines={1}>
              Experimentell
            </Text>
          </View>
        </View>

        <View style={styles.headerRight}>
          {onResetFilter && (
            <TouchableOpacity
              onPress={onResetFilter}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              style={[
                styles.backBtn,
                { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
              ]}
              accessibilityRole="button"
              accessibilityLabel="Zurück zu allen Spaces"
            >
              <Text style={[styles.backBtnText, { color: colors.textSecondary }]}>
                Alle Spaces
              </Text>
            </TouchableOpacity>
          )}
          <Ionicons
            name={isExpanded ? 'chevron-up' : 'chevron-down'}
            size={16}
            color={colors.textMuted}
            style={{ marginLeft: 8, flexShrink: 0 }}
          />
        </View>
      </TouchableOpacity>

      {isExpanded && (
        <View style={[styles.expandedBody, { borderTopColor: colors.borderSubtle }]}>
          <Text style={[styles.descriptionText, { color: colors.textSecondary }]}>
            Sucht im Hintergrund per geplanter Gemini-Websuche nach überprüften Primärquellen,
            technischen Mechanismen und vertiefenden Essays passend zu deinen Interessen und
            Lesezeichen. Jederzeit in den Einstellungen unter Modulen abschaltbar.
          </Text>

          <View
            style={[
              styles.briefBox,
              { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderSubtle }
            ]}
          >
            <Text style={[styles.briefLabel, { color: colors.textMuted }]}>
              Aktives Suchprofil
            </Text>
            <Text style={[styles.briefText, { color: colors.textPrimary }]}>
              {brief.summaryLine}
            </Text>
          </View>

          <View style={styles.inputSection}>
            <Text style={[styles.inputLabel, { color: colors.textSecondary }]}>
              Nächste Suche ausrichten (optional, 1 Satz)
            </Text>
            <TextInput
              value={directive}
              onChangeText={setDirective}
              placeholder="z. B. Technische Analysen zu Reasoning-Modellen und Inferenzkosten"
              placeholderTextColor={colors.textMuted}
              maxLength={220}
              editable={!isRunningOnDemand}
              style={[
                styles.textInput,
                {
                  color: colors.textPrimary,
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.borderSubtle
                }
              ]}
            />
          </View>

          <View style={styles.actionsRow}>
            <TouchableOpacity
              activeOpacity={0.85}
              onPress={() => void handleRunPress()}
              disabled={isRunningOnDemand}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: colors.accent,
                  opacity: isRunningOnDemand ? 0.65 : 1
                }
              ]}
              accessibilityRole="button"
              accessibilityLabel="Jetzt gezielt suchen"
            >
              {isRunningOnDemand ? (
                <ActivityIndicator size="small" color="#FFFFFF" style={{ marginRight: 6 }} />
              ) : (
                <Ionicons
                  name="search-outline"
                  size={14}
                  color="#FFFFFF"
                  style={{ marginRight: 6 }}
                />
              )}
              <Text style={styles.primaryBtnText}>
                {isRunningOnDemand ? 'Quellen werden geprüft…' : 'Jetzt gezielt suchen'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              activeOpacity={0.8}
              onPress={() => void handleSaveDirective()}
              disabled={isRunningOnDemand}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: colors.surfaceSecondary,
                  borderColor: colors.borderSubtle
                }
              ]}
              accessibilityRole="button"
              accessibilityLabel="Suchfokus speichern"
            >
              <Text style={[styles.secondaryBtnText, { color: colors.textPrimary }]}>
                {savedNotice ? 'Fokus gespeichert' : 'Fokus speichern'}
              </Text>
            </TouchableOpacity>

            {directive.trim().length > 0 && (
              <TouchableOpacity
                activeOpacity={0.8}
                onPress={() => void handleClearDirective()}
                disabled={isRunningOnDemand}
                style={styles.clearLinkBtn}
                accessibilityRole="button"
                accessibilityLabel="Suchfokus zurücksetzen"
              >
                <Text style={[styles.clearLinkText, { color: colors.textMuted }]}>
                  Zurücksetzen
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {Boolean(statusMessage) && (
            <Text style={[styles.statusText, { color: colors.textSecondary }]}>
              {statusMessage}
            </Text>
          )}

          {scoutItemCount === 0 && !isRunningOnDemand && (
            <Text style={[styles.emptyHintText, { color: colors.textMuted }]}>
              Aktuell liegen noch keine ungesehenen Scout-Entdeckungen vor. Geplante Läufe werden
              automatisch bereitgestellt; mit hinterlegtem Gemini-Schlüssel kannst du oben sofort
              eine geprüfte Suche starten.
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
    marginBottom: spacing.md,
    overflow: 'hidden'
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    minHeight: 48
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    minWidth: 0
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0
  },
  title: {
    fontSize: typography.sizes.bodySmall,
    fontWeight: '700',
    letterSpacing: -0.1,
    flexShrink: 1
  },
  badgePill: {
    marginLeft: 8,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: 1,
    flexShrink: 0
  },
  badgePillText: {
    fontSize: 11,
    fontWeight: '600'
  },
  backBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  backBtnText: {
    fontSize: 11.5,
    fontWeight: '600'
  },
  expandedBody: {
    borderTopWidth: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    gap: spacing.sm
  },
  descriptionText: {
    fontSize: 13,
    lineHeight: 19
  },
  briefBox: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    borderWidth: 1,
    gap: 2
  },
  briefLabel: {
    fontSize: 11,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.3
  },
  briefText: {
    fontSize: 12.5,
    lineHeight: 18,
    fontWeight: '500'
  },
  inputSection: {
    gap: 6,
    marginTop: 2
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '600'
  },
  textInput: {
    borderWidth: 1,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 9,
    fontSize: 13
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 4
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 13,
    paddingVertical: 8,
    borderRadius: radius.pill
  },
  primaryBtnText: {
    color: '#FFFFFF',
    fontSize: 12.5,
    fontWeight: '700'
  },
  secondaryBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: radius.pill,
    borderWidth: 1
  },
  secondaryBtnText: {
    fontSize: 12.5,
    fontWeight: '600'
  },
  clearLinkBtn: {
    paddingHorizontal: 6,
    paddingVertical: 6
  },
  clearLinkText: {
    fontSize: 12,
    fontWeight: '500'
  },
  statusText: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 2
  },
  emptyHintText: {
    fontSize: 12.5,
    lineHeight: 18,
    marginTop: 2
  }
});
