// Minimal, non-validating XML parser for RSS, Torznab/Newznab and XML-RPC payloads.
// Safe by construction: only the five predefined and numeric entities are expanded,
// DOCTYPE declarations (and any custom entities in them) are skipped, depth is capped.

export interface XmlElement {
  name: string;
  attrs: Record<string, string>;
  children: XmlElement[];
  text: string;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const MAX_DEPTH = 256;

export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
    if (e[0] !== '#') return NAMED[e] ?? m;
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
  });
}

export function escapeXml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' })[c]};`);
}

const NAME = /[^\s/>]+/y;
const ATTR = /\s*([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
const TAG_END = /\s*(\/?)>/y;

function fail(msg: string): never {
  throw new Error(`Malformed XML: ${msg}`);
}

function find(src: string, needle: string, from: number): number {
  const at = src.indexOf(needle, from);
  if (at < 0) fail(`missing "${needle}"`);
  return at;
}

/** Parses a document and returns its root element. */
export function parseXml(src: string): XmlElement {
  const doc: XmlElement = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlElement[] = [doc];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < src.length) {
    const top = stack[stack.length - 1]!;
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      top.text += decodeEntities(src.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      i = find(src, '-->', lt + 4) + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = find(src, ']]>', lt + 9);
      top.text += src.slice(lt + 9, end);
      i = end + 3;
    } else if (src.startsWith('<?', lt)) {
      i = find(src, '?>', lt + 2) + 2;
    } else if (src.startsWith('<!', lt)) {
      // DOCTYPE and friends, possibly with an internal subset in [...]: skipped entirely.
      let j = lt + 2;
      let depth = 0;
      for (; j < src.length; j++) {
        const c = src[j];
        if (c === '[') depth++;
        else if (c === ']') depth--;
        else if (c === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (src[lt + 1] === '/') {
      const end = find(src, '>', lt);
      const name = src.slice(lt + 2, end).trim();
      const el = stack.pop();
      if (!el || stack.length === 0 || el.name !== name) fail(`unexpected </${name}>`);
      i = end + 1;
    } else {
      NAME.lastIndex = lt + 1;
      const name = NAME.exec(src)?.[0];
      if (!name) fail('empty tag name');
      const el: XmlElement = { name, attrs: {}, children: [], text: '' };
      let pos = NAME.lastIndex;
      for (;;) {
        ATTR.lastIndex = pos;
        const a = ATTR.exec(src);
        if (!a) break;
        el.attrs[a[1]!] = decodeEntities(a[2] ?? a[3] ?? '');
        pos = ATTR.lastIndex;
      }
      TAG_END.lastIndex = pos;
      const end = TAG_END.exec(src);
      if (!end) fail(`bad tag <${name}>`);
      top.children.push(el);
      if (!end[1]) {
        if (stack.length > MAX_DEPTH) fail('nested too deeply');
        stack.push(el);
      }
      i = TAG_END.lastIndex;
    }
  }
  if (stack.length !== 1) fail(`unclosed <${stack[stack.length - 1]!.name}>`);
  const root = doc.children[0];
  if (!root) fail('no root element');
  return root;
}

export function child(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return el?.children.find((c) => c.name === name);
}

export function children(el: XmlElement | undefined, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.name === name) : [];
}

/** Trimmed text content of an element (or of its named child). */
export function textOf(el: XmlElement | undefined, name?: string): string {
  const target = name === undefined ? el : child(el, name);
  return target ? target.text.trim() : '';
}
