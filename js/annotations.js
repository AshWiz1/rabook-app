// Highlights & personal notes — the data model plus the export formats.
//
// Stored inside the .rabook artifact as `annotations.json` (next to book.json / sync.json,
// both in on-device storage and in exported/imported/published zips), so highlights and
// notes travel with the book as a whole:
//
//   annotations.json
//   { "version": 1, "updated_at": 1767...,
//     "highlights": [
//       { "id": "hl_ab12cd34", "chapter": 3,
//         "ranges": [{ "block": 12, "start": 40, "end": 91 }],   // char offsets into block.text
//         "quote": "the highlighted text", "note": "my note",
//         "created_at": 1767..., "updated_at": 1767... } ] }
//
// A highlight can span several blocks in one chapter (one range per block); `quote` is the
// plain-text snapshot used for display/export so it stays readable even without the EPUB.

export const ANNOTATIONS_FILE = 'annotations.json';

export function emptyAnnotations() {
  return { version: 1, updated_at: 0, highlights: [] };
}

export function newHighlightId() {
  try {
    return 'hl_' + crypto.randomUUID().replace(/-/g, '').slice(0, 10);
  } catch {
    return 'hl_' + Math.random().toString(36).slice(2, 12);
  }
}

export function normalizeAnnotations(raw) {
  const out = emptyAnnotations();
  if (!raw || typeof raw !== 'object') return out;
  const arr = Array.isArray(raw.highlights) ? raw.highlights : [];
  for (const h of arr) {
    if (!h || typeof h !== 'object') continue;
    if (!Number.isInteger(h.chapter) || h.chapter < 0) continue;
    const ranges = (Array.isArray(h.ranges) ? h.ranges : [])
      .map((r) => ({
        block: Number.isInteger(r && r.block) ? r.block : -1,
        start: Number.isInteger(r && r.start) ? r.start : -1,
        end: Number.isInteger(r && r.end) ? r.end : -1,
      }))
      .filter((r) => r.block >= 0 && r.start >= 0 && r.end > r.start);
    if (!ranges.length) continue;
    out.highlights.push({
      id: typeof h.id === 'string' && h.id ? h.id : newHighlightId(),
      chapter: h.chapter,
      ranges,
      quote: typeof h.quote === 'string' ? h.quote : '',
      note: typeof h.note === 'string' ? h.note : '',
      created_at: Number.isFinite(h.created_at) ? h.created_at : Date.now(),
      updated_at: Number.isFinite(h.updated_at) ? h.updated_at : Date.now(),
    });
  }
  if (Number.isFinite(raw.updated_at)) out.updated_at = raw.updated_at;
  return out;
}

export function sortHighlights(highlights) {
  return (highlights || []).slice().sort((a, b) => (
    a.chapter - b.chapter
    || a.ranges[0].block - b.ranges[0].block
    || a.ranges[0].start - b.ranges[0].start
  ));
}

function chapterTitle(book, ci) {
  const ch = book && book.chapters && book.chapters[ci];
  return (ch && ch.title) || `Chapter ${ci + 1}`;
}

function isoDate(ts) {
  try { return new Date(ts).toISOString(); } catch { return ''; }
}

/** Filename-safe base for exports: the book title, minus characters Windows/Android reject. */
export function highlightsFileBase(book) {
  const t = String((book && book.title) || 'book').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return t || 'book';
}

/**
 * Structured export for AI / note-taking tools: one object per highlight with the book
 * info, chapter title, plain-text quote, personal note and timestamps.
 */
export function buildHighlightsJson(book, annotations) {
  const hs = sortHighlights((annotations && annotations.highlights) || []);
  return {
    format: 'rabook-highlights',
    version: 1,
    book: { id: book.id || '', title: book.title || '', author: book.author || '' },
    exported_at: new Date().toISOString(),
    highlight_count: hs.length,
    highlights: hs.map((h) => ({
      id: h.id,
      chapter: h.chapter,
      chapter_title: chapterTitle(book, h.chapter),
      quote: h.quote || '',
      note: h.note || '',
      created_at: isoDate(h.created_at),
      updated_at: isoDate(h.updated_at),
      locations: (h.ranges || []).map((r) => ({ block: r.block, start: r.start, end: r.end })),
    })),
  };
}

/**
 * Markdown export (grouped by chapter, quotes as blockquotes, notes under each quote) —
 * easy to read, paste into any LLM chat, or drop into a notes app.
 */
export function buildHighlightsMarkdown(book, annotations) {
  const hs = sortHighlights((annotations && annotations.highlights) || []);
  const title = (book && book.title) || 'Untitled';
  const author = (book && book.author) || '';
  const lines = [];
  lines.push(`# Highlights — ${title}${author ? ` (${author})` : ''}`);
  lines.push('');
  lines.push(`*${hs.length} highlight${hs.length === 1 ? '' : 's'} · exported ${new Date().toISOString().slice(0, 10)}*`);
  if (!hs.length) {
    lines.push('', '_No highlights yet._');
    return lines.join('\n') + '\n';
  }
  let lastCh = null;
  for (const h of hs) {
    if (h.chapter !== lastCh) {
      lastCh = h.chapter;
      lines.push('', `## ${chapterTitle(book, h.chapter)}`);
    }
    lines.push('');
    const paras = String(h.quote || '').split(/\n+/).map((x) => x.trim()).filter(Boolean);
    if (!paras.length) lines.push('> ');
    for (const para of paras) lines.push(`> ${para}`);
    const note = String(h.note || '').trim();
    if (note) {
      lines.push('');
      const nl = note.split(/\r?\n/);
      lines.push(`**Note:** ${nl[0]}`);
      for (let i = 1; i < nl.length; i++) lines.push(nl[i]);
    }
    lines.push('', '---');
  }
  return lines.join('\n') + '\n';
}
