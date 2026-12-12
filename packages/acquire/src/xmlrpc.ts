import { child, children, escapeXml, parseXml, textOf, type XmlElement } from './xml.ts';

export type XmlRpcValue = string | number | boolean | Uint8Array | XmlRpcValue[] | { [key: string]: XmlRpcValue };

function encodeValue(v: XmlRpcValue): string {
  if (typeof v === 'string') return `<value><string>${escapeXml(v)}</string></value>`;
  if (typeof v === 'boolean') return `<value><boolean>${v ? 1 : 0}</boolean></value>`;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`Cannot encode non-finite XML-RPC number: ${v}`);
    if (!Number.isInteger(v)) return `<value><double>${v}</double></value>`;
    return Math.abs(v) < 2 ** 31 ? `<value><i4>${v}</i4></value>` : `<value><i8>${v}</i8></value>`;
  }
  if (v instanceof Uint8Array) return `<value><base64>${Buffer.from(v).toString('base64')}</base64></value>`;
  if (Array.isArray(v)) return `<value><array><data>${v.map(encodeValue).join('')}</data></array></value>`;
  const members = Object.entries(v).map(([k, m]) => `<member><name>${escapeXml(k)}</name>${encodeValue(m)}</member>`);
  return `<value><struct>${members.join('')}</struct></value>`;
}

export function encodeCall(method: string, params: XmlRpcValue[]): string {
  const ps = params.map((p) => `<param>${encodeValue(p)}</param>`).join('');
  return `<?xml version="1.0"?><methodCall><methodName>${escapeXml(method)}</methodName><params>${ps}</params></methodCall>`;
}

function decodeValue(el: XmlElement): XmlRpcValue {
  const typed = el.children[0];
  if (!typed) return el.text;
  const t = typed.text.trim();
  switch (typed.name) {
    case 'i4': case 'i8': case 'ex:i8': case 'int': case 'double':
      return Number(t);
    case 'nil': case 'ex:nil':
      return '';
    case 'boolean':
      return t === '1';
    case 'base64':
      return new Uint8Array(Buffer.from(t, 'base64'));
    case 'array':
      return children(child(typed, 'data'), 'value').map(decodeValue);
    case 'struct': {
      const out: Record<string, XmlRpcValue> = {};
      for (const m of children(typed, 'member')) {
        const v = child(m, 'value');
        if (v) out[textOf(m, 'name')] = decodeValue(v);
      }
      return out;
    }
    default:
      return typed.text;
  }
}

/** Decodes a methodResponse; faults become thrown errors with the server's message. */
export function decodeResponse(xml: string): XmlRpcValue {
  const root = parseXml(xml);
  const fault = child(child(root, 'fault'), 'value');
  if (fault) {
    const f = decodeValue(fault) as Record<string, XmlRpcValue>;
    throw new Error(String(f.faultString ?? 'XML-RPC fault'));
  }
  const value = child(child(child(root, 'params'), 'param'), 'value');
  if (!value) throw new Error('Malformed XML-RPC response');
  return decodeValue(value);
}
