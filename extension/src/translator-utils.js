/**
 * Pure text cleaning, word-vs-sentence routing, and ECDICT formatting helpers.
 */

export function cleanPdfSelectionText(raw) {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    // Join hyphenated words broken across PDF lines: "nucleo-\nphilic" -> "nucleophilic"
    .replace(/([A-Za-z])-\s*\r?\n\s*([A-Za-z])/g, '$1$2')
    // Replace remaining line breaks with spaces
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifySelectionQuery(cleaned) {
  if (!cleaned) return { mode: 'empty', query: '' };
  const stripped = cleaned.replace(/^[\s.,;:!?()[\]"'“”‘’]+|[\s.,;:!?()[\]"'“”‘’]+$/g, '');
  if (!stripped) return { mode: 'empty', query: '' };

  const hasLatin = /[A-Za-z]/.test(stripped);
  const hasCjkOrKana = /[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/.test(stripped);
  const hasSentencePunct = /[.!?;。！？；]/.test(stripped);
  const tokens = stripped.split(/\s+/).filter(Boolean);

  if (hasLatin && !hasCjkOrKana && !hasSentencePunct && tokens.length <= 2 && stripped.length <= 42) {
    return { mode: 'word', query: stripped };
  }
  return { mode: 'sentence', query: cleaned };
}

const TAG_LABELS = {
  zk: '中考',
  gk: '高考',
  cet4: 'CET4',
  cet6: 'CET6',
  ky: '考研',
  toefl: 'TOEFL',
  ielts: 'IELTS',
  gre: 'GRE'
};

export function formatExamTags(tagStr) {
  if (!tagStr) return [];
  return tagStr
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => TAG_LABELS[t.toLowerCase()] || t.toUpperCase());
}

export function extractConciseChineseNote(entry, fallbackText = '') {
  if (!entry) return fallbackText;
  const word = entry.word || '';
  const transLines = (entry.translation || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join('；');
  if (!transLines) return fallbackText;
  const phonetic = entry.phonetic ? ` [${entry.phonetic}]` : '';
  return `${word}${phonetic}: ${transLines}`;
}
