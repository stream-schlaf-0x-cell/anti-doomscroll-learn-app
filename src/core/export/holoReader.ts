import type { FeedItem } from '../domain/types';

const headerText = (value: string) => value.replace(/\s+/gu, ' ').trim().slice(0, 180);

export function readingCopyLabel(item: FeedItem, text: string): string {
  if (item.evidenceTier === 'metadata_only') return 'Quellennotiz';
  if (item.evidenceTier === 'multiple_sources') return 'Quellensynthese';
  if (item.evidenceTier === 'publisher_excerpt') return 'Herausgeber-Auszug';
  return /(?:…|\.{3})\s*$/.test(text) ? 'Gekürzte Lesefassung' : 'Lesefassung';
}

/** HOLO's library reads Markdown with title/author front matter. Stable bytes
 * make a second import recognizable. No profile, notes or export timestamps. */
export function buildHoloReadingCopy(item: FeedItem, readerText: string) {
  const clean = (value: string) => value.replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}]/gu, c => c === '\n' || c === '\t' ? c : ' ').trim();
  const title = headerText(clean(item.title)) || 'Lektüre aus Atmen';
  const ref = item.sourceReferences[0];
  const publisher = headerText(clean(ref?.publisher || item.sourceDomain || ''));
  const author = headerText(clean(ref?.author || publisher));
  const links = new Set<string>();
  for (const url of [item.canonicalUrl, ...item.sourceReferences.map(source => source.originalUrl)]) {
    if (!url) continue;
    try {
      const parsed = new URL(url);
      if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
        links.add(parsed.href);
      }
    } catch { /* Skip malformed references. */ }
  }

  // Local text only. Keep captions, omit embedded remote images.
  const text = clean(readerText)
    .replace(/!\[([^\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/<img\b[^>]*>/gi, '');
  const source = [publisher, ...links].filter(Boolean).join('\n\n');
  const label = [
    'Atmen', readingCopyLabel(item, text),
    item.aiAssisted || item.enrichmentTier === 'ai' ? 'KI-unterstützt' : '',
    item.isDemonstration ? 'Beispielbeitrag' : ''
  ].filter(Boolean).join(' · ');
  const content = [
    ['---', 'title: "' + title + '"', 'author: "' + author + '"', '---'].join('\n'),
    text,
    '## Herkunft',
    label,
    source
  ].filter(Boolean).join('\n\n') + '\n';
  const slug = title.replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 64).replace(/^-+|-+$/g, '');
  return { filename: 'Atmen-' + (slug || 'Lektuere') + '.md', content };
}
