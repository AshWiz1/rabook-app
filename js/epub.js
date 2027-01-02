// EPUB parsing in the browser: zip bytes -> { title, author, language, chapters, cover }
// Same rules as the server-side parser epub_reader.py (spine order, nav/NCX TOC, block extraction).

const INLINE_SKIP = new Set(['script', 'style', 'sup', 'rt', 'rp']);
const HEADING = { h1: 'h1', h2: 'h2', h3: 'h3', h4: 'h3', h5: 'h4', h6: 'h4' };
const TEXT_BLOCK = { p: 'p', li: 'li', figcaption: 'p', pre: 'pre', dt: 'p', dd: 'p' };
const BLOCKISH = new Set([
  'p', 'li', 'blockquote', 'pre', 'dt', 'dd', 'figcaption', 'table',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'dl',
]);
const SKIP = new Set(['script', 'style', 'nav', 'head', 'svg', 'noscript', 'template', 'aside']);

export function localName(el) {
  return (el.localName || el.nodeName || '').toLowerCase();
}

export function cleanWs(t) {
  return String(t)
    .replace(/\u00ad/g, '')
    .replace(/\u200b/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function elementText(el) {
  const parts = [];
  const rec = (e) => {
    const tag = localName(e);
    if (INLINE_SKIP.has(tag)) return;
    if (tag === 'br' || tag === 'img') {
      parts.push(' ');
      return;
    }
    for (const n of e.childNodes) {
      if (n.nodeType === 3) parts.push(n.nodeValue);
      else if (n.nodeType === 1) rec(n);
    }
  };
  rec(el);
  return cleanWs(parts.join(''));
}

function hasBlockDesc(el) {
  for (const d of el.querySelectorAll('*')) {
    if (BLOCKISH.has(localName(d))) return true;
  }
  return false;
}

const LETTER_RE = /\p{L}/u;

export function extractBlocks(doc, anchors = null) {
  const body = doc.body || doc.documentElement;
  const out = [];
  const emit = (kind, text) => {
    if (text && LETTER_RE.test(text)) out.push({ type: kind, text });
  };
  const walk = (el, ctx) => {
    for (const child of el.children) {
      const tag = localName(child);
      if (SKIP.has(tag)) continue;
      // remember where each element id lands in the block list (TOC "#fragment" targets)
      if (anchors) {
        const id = child.getAttribute('id');
        if (id && !anchors.has(id)) anchors.set(id, out.length);
      }
      if (HEADING[tag]) {
        emit(HEADING[tag], elementText(child));
      } else if (TEXT_BLOCK[tag]) {
        emit(ctx === 'quote' ? 'quote' : TEXT_BLOCK[tag], elementText(child));
      } else if (tag === 'blockquote') {
        if (hasBlockDesc(child)) walk(child, 'quote');
        else emit('quote', elementText(child));
      } else if (['ul', 'ol', 'dl', 'table', 'tr', 'td', 'th', 'tbody', 'thead'].includes(tag)) {
        walk(child, ctx);
      } else {
        if (hasBlockDesc(child)) walk(child, ctx);
        else emit(ctx === 'quote' ? 'quote' : 'p', elementText(child));
      }
    }
  };
  walk(body, null);
  return out;
}

function normalizePath(p) {
  const parts = [];
  for (const seg of String(p).replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

function dirname(p) {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(0, i) : '';
}

function resolveHref(href, baseDir) {
  let clean = String(href).split('#')[0];
  try {
    clean = decodeURIComponent(clean);
  } catch { /* keep raw */ }
  return normalizePath(baseDir ? baseDir + '/' + clean : clean);
}

function resolveHrefParts(href, baseDir) {
  const raw = String(href || '');
  const hash = raw.indexOf('#');
  const filePart = hash >= 0 ? raw.slice(0, hash) : raw;
  let fragment = hash >= 0 ? raw.slice(hash + 1) : '';
  try {
    fragment = decodeURIComponent(fragment);
  } catch { /* keep raw */ }
  return { path: filePart ? resolveHref(filePart, baseDir) : null, fragment };
}

function zipGet(zip, path) {
  return zip.file(path) || zip.file(path.replace(/^\/+/, '')) || null;
}

export async function parseEpub(bytes) {
  if (typeof JSZip === 'undefined') throw new Error('JSZip not loaded');
  let zip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch (e) {
    throw new Error('Not a valid EPUB file (bad zip archive)');
  }
  const containerFile = zipGet(zip, 'META-INF/container.xml');
  if (!containerFile) throw new Error('Not a valid EPUB (missing META-INF/container.xml)');
  const parser = new DOMParser();
  const containerXml = parser.parseFromString(await containerFile.async('string'), 'application/xml');
  const rootfile = [...containerXml.getElementsByTagName('*')].find((e) => localName(e) === 'rootfile');
  const opfPath = rootfile && rootfile.getAttribute('full-path');
  if (!opfPath) throw new Error('Not a valid EPUB (no rootfile in container.xml)');
  const opfFile = zipGet(zip, opfPath);
  if (!opfFile) throw new Error('EPUB package document missing');
  const opfDir = dirname(opfPath);
  const opf = parser.parseFromString(await opfFile.async('string'), 'application/xml');
  const all = [...opf.getElementsByTagName('*')];
  const firstText = (name) => {
    const el = all.find((e) => localName(e) === name);
    return el ? cleanWs(el.textContent) : '';
  };
  const title = (firstText('title') || 'Untitled').slice(0, 400);
  const author = firstText('creator').slice(0, 400);
  const language = (firstText('language') || 'en').slice(0, 20);

  const manifest = {};
  let coverIdFromMeta = null;
  for (const el of all) {
    const tag = localName(el);
    if (tag === 'meta' && el.getAttribute('name') === 'cover') coverIdFromMeta = el.getAttribute('content');
    if (tag === 'item') {
      manifest[el.getAttribute('id') || ''] = {
        href: el.getAttribute('href') || '',
        media: el.getAttribute('media-type') || '',
        props: (el.getAttribute('properties') || '').split(/\s+/).filter(Boolean),
      };
    }
  }

  // spine (reading order)
  const spine = [];
  for (const el of all) {
    if (localName(el) !== 'itemref') continue;
    if ((el.getAttribute('linear') || 'yes').toLowerCase() === 'no') continue;
    const it = manifest[el.getAttribute('idref') || ''];
    if (it && it.href) spine.push(resolveHref(it.href, opfDir));
  }

  // table of contents — the EPUB's own TOC, keeping its hierarchy and labels verbatim.
  // Flat list in document order: { label, depth, path, fragment }.
  const tocEntries = [];
  let navPath = null;
  const navItem = Object.values(manifest).find((it) => it.props.includes('nav'));
  if (navItem) {
    navPath = resolveHref(navItem.href, opfDir);
    const f = zipGet(zip, navPath);
    if (f) {
      try {
        const nd = parser.parseFromString(await f.async('string'), 'text/html');
        const navs = [...nd.getElementsByTagName('nav')];
        const tocNav = navs.find((n) => {
          const t = n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '';
          return t.split(/\s+/).includes('toc');
        }) || navs[0];
        if (tocNav) {
          const navDir = dirname(navPath);
          const parseOl = (ol, depth) => {
            for (const li of ol.children) {
              if (localName(li) !== 'li') continue;
              const kids = [...li.children];
              const a = kids.find((c) => localName(c) === 'a' && c.getAttribute('href'));
              const labelEl = a || kids.find((c) => localName(c) === 'a' || localName(c) === 'span');
              const label = labelEl ? cleanWs(labelEl.textContent).slice(0, 200) : '';
              const sub = kids.find((c) => localName(c) === 'ol' || localName(c) === 'ul');
              if (label) {
                const parts = a ? resolveHrefParts(a.getAttribute('href'), navDir) : { path: null, fragment: '' };
                tocEntries.push({ label, depth, path: parts.path, fragment: parts.fragment });
                if (sub) parseOl(sub, depth + 1);
              } else if (sub) {
                parseOl(sub, depth);
              }
            }
          };
          const topOl = [...tocNav.children].find((c) => localName(c) === 'ol' || localName(c) === 'ul')
            || [...tocNav.getElementsByTagName('ol')][0] || [...tocNav.getElementsByTagName('ul')][0];
          if (topOl) parseOl(topOl, 0);
        }
      } catch { /* ignore nav errors */ }
    }
  }
  if (!tocEntries.length) {
    // EPUB2 NCX (nested navPoints)
    const ncx = Object.values(manifest).find((it) => it.media === 'application/x-dtbncx+xml');
    if (ncx) {
      const ncxPath = resolveHref(ncx.href, opfDir);
      const f = zipGet(zip, ncxPath);
      if (f) {
        try {
          const xd = parser.parseFromString(await f.async('string'), 'application/xml');
          const ncxDir = dirname(ncxPath);
          const navMap = [...xd.getElementsByTagName('*')].find((e) => localName(e) === 'navmap');
          const parsePoints = (parent, depth) => {
            for (const el of [...parent.children]) {
              if (localName(el) !== 'navpoint') continue;
              const kids = [...el.children];
              const navLabel = kids.find((c) => localName(c) === 'navlabel');
              const textEl = navLabel ? [...navLabel.getElementsByTagName('*')].find((e) => localName(e) === 'text') : null;
              const label = textEl ? cleanWs(textEl.textContent).slice(0, 200) : '';
              const contentEl = kids.find((c) => localName(c) === 'content');
              const src = contentEl ? contentEl.getAttribute('src') : '';
              const hasSub = kids.some((c) => localName(c) === 'navpoint');
              if (label) {
                const parts = src ? resolveHrefParts(src, ncxDir) : { path: null, fragment: '' };
                tocEntries.push({ label, depth, path: parts.path, fragment: parts.fragment });
                if (hasSub) parsePoints(el, depth + 1);
              } else if (hasSub) {
                parsePoints(el, depth);
              }
            }
          };
          if (navMap) parsePoints(navMap, 0);
        } catch { /* ignore */ }
      }
    }
  }
  const tocLabelByPath = new Map();
  for (const e of tocEntries) {
    if (e.path && e.label && !tocLabelByPath.has(e.path)) tocLabelByPath.set(e.path, e.label);
  }

  // cover image
  let cover = null;
  const coverItem = Object.values(manifest).find((it) => it.props.includes('cover-image')) || (coverIdFromMeta ? manifest[coverIdFromMeta] : null);
  if (coverItem) {
    const cp = resolveHref(coverItem.href, opfDir);
    const f = zipGet(zip, cp);
    if (f) {
      const ext0 = (cp.split('.').pop() || 'jpg').toLowerCase();
      const ext = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext0) ? ext0 : 'jpg';
      try {
        cover = { name: 'cover.' + ext, bytes: await f.async('uint8array') };
      } catch { /* ignore */ }
    }
  }

  // chapters — one per spine document (EPUB reading order); record block anchors per id
  const rawChapters = [];
  for (const path of spine) {
    if (path === navPath) continue;
    const f = zipGet(zip, path);
    if (!f) continue;
    let blocks;
    const anchors = new Map();
    try {
      const doc = parser.parseFromString(await f.async('string'), 'text/html');
      blocks = extractBlocks(doc, anchors);
    } catch { continue; }
    if (!blocks.length) continue;
    const heading = blocks.find((b) => b.type === 'h1' || b.type === 'h2' || b.type === 'h3');
    // chapter title: the EPUB's own TOC label for this document, else its first heading
    const chTitle = (tocLabelByPath.get(path) || (heading && heading.text) || `Chapter ${rawChapters.length + 1}`).slice(0, 200);
    rawChapters.push({ title: chTitle, blocks, anchors, paths: [path], _chars: blocks.reduce((a, b) => a + b.text.length, 0) });
  }
  // merge tiny fragments (e.g. split-per-paragraph epubs) into the previous chapter
  const merged = [];
  for (const ch of rawChapters) {
    const startsHeading = ch.blocks.length && ch.blocks[0].type.startsWith('h');
    if (merged.length && ch._chars < 140 && !startsHeading) {
      const m = merged[merged.length - 1];
      const base = m.blocks.length;
      for (const [id, bi] of ch.anchors) if (!m.anchors.has(id)) m.anchors.set(id, base + bi);
      m.blocks.push(...ch.blocks);
      m.paths.push(...ch.paths);
      m._chars += ch._chars;
    } else {
      merged.push(ch);
    }
  }
  const chapters = merged.map((c) => ({ title: c.title, blocks: c.blocks }));
  if (!chapters.length) throw new Error('No readable text chapters found in this EPUB');
  const pathToChapter = new Map();
  merged.forEach((c, i) => {
    for (const p of c.paths) if (!pathToChapter.has(p)) pathToChapter.set(p, i);
  });

  // reader TOC: EPUB hierarchy/labels verbatim, mapped onto chapter + block indexes.
  // chapter = -1 means the target couldn't be mapped (heading/group row or missing file).
  const toc = tocEntries.map((e) => {
    let chapter = -1;
    let block = null;
    if (e.path && pathToChapter.has(e.path)) {
      chapter = pathToChapter.get(e.path);
      if (e.fragment) {
        const a = merged[chapter].anchors;
        if (a && a.has(e.fragment)) block = a.get(e.fragment);
      }
    }
    return { label: e.label, depth: e.depth, chapter, block, heading: e.path ? 0 : 1 };
  });
  return { title, author, language, chapters, cover, toc };
}
