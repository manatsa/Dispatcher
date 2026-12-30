// Keys: finding them in a tool's settings, and keeping them out of everything that is printed.
const KEY = String.raw`\b(sk-[A-Za-z0-9_-]{16,}|sk_live_\w{16,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|xox[abprs]-[\w-]{16,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|glpat-[\w-]{16,})`;
const ADDRESS = String.raw`(:\/\/[^\/\s:@]+:)([^@\s\/$<{%][^@\s\/]*)@`;

// What follows "Bearer", "--api-key" or "TOKEN=", when it looks made by a machine.
const VALUE = String.raw`(?![$<{%])(?=[^\s"',]{0,2000}\d)[^\s"',]{12,}`;
const NAMED = new RegExp(String.raw`(\b(?:Bearer|Basic)\s+|--?[\w-]{0,200}(?:key|token|secret|password)["']?[\s=,]+["']?|\w{0,60}(?:key|token|secret|password)["']?\s*[=:]\s*["']?)${VALUE}`, 'gi');

// Redact recognised secrets from a string and change nothing else (control chars, ANSI escapes
// and all). clean() adds control-char stripping on top, which suits plain audit text but destroys
// a live terminal stream, so a PTY stream hides with this instead.
export const hide = (text) => text.replace(new RegExp(KEY, 'g'), '[key hidden]').replace(new RegExp(ADDRESS, 'g'), '$1[hidden]@').replace(NAMED, '$1[hidden]');

// An ANSI control sequence (colour, cursor move). It sits between a letter and a key in a
// coloured stream, where `hide`'s leading \b would miss the key. For matching only, each is
// collapsed to a NUL — a non-word char, so the boundary holds — then restored after.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const hideStream = (text) => {
  const codes = [];
  const marked = text.replace(ANSI, (s) => { codes.push(s); return '\x00'; });
  let i = 0;
  return hide(marked).replace(/\x00/g, () => codes[i++] ?? '');
};

// A NAMED trigger (Bearer, --api-key=, token:) that sits right before the trailing token, so
// the two are held and released together — `hide` needs the prefix to recognise the value.
const PREFIX = /(?:\bBearer\s+|\bBasic\s+|--?[\w-]*(?:key|token|secret|password)["']?[\s=,]+["']?|\w*(?:key|token|secret|password)["']?\s*[=:]\s*["']?)$/i;
// Could this trailing text still be the start of a secret? Then keep holding it even when idle.
const SUSPECT = (s) => /sk-|sk_live_|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|AIza|glpat-|key|token|secret|password|bearer|basic/i.test(s) || (s.replace(ANSI, '').length >= 12 && /\d/.test(s));

// Boundary-safe streaming redaction. The recognised secrets have no upper bound but a value
// runs until whitespace, a quote, a comma, or a control char, so this releases everything up
// to the last such delimiter (after `hideStream`) and holds only the still-growing trailing
// token (plus any NAMED prefix before it), which a later chunk could extend into a key. On a
// delimiter-free run past `cap` it suppresses rather than leak. `drain()` lets a caller flush
// a stalled tail that cannot be a secret, so an interactive prompt is not held back. Use this
// for any stream (a PTY, a tailed log); `hide`/`clean` are for a whole string you already hold.
export function redactor(cap = 1 << 16) {
  let buf = '';
  let hush = false; // inside an oversized delimiter-free run being suppressed
  const tail = /[^\s\x00-\x1f\x7f-\x9f"',]*$/; // the trailing token that a later chunk could still grow
  const delim = /[\s\x00-\x1f\x7f-\x9f"',]/;
  const flushable = () => { // the longest safe-to-release prefix of buf, and the held remainder
    const token = tail.exec(buf)[0];
    const pre = buf.slice(0, buf.length - token.length);
    const pm = PREFIX.exec(pre);
    let cut = pm ? pm.index : pre.length;
    const open = /\x1b(\[[0-9;?]*[ -/]*)?$/.exec(buf.slice(0, cut)); // never split an ANSI sequence from the key it may precede
    if (open) cut = open.index;
    return cut;
  };
  const self = {
    push(chunk) {
      let out = '';
      if (hush) { // drop the rest of the suppressed run until a delimiter ends it
        const m = delim.exec(chunk);
        if (!m) return '';
        chunk = chunk.slice(m.index);
        hush = false;
      }
      buf += chunk;
      const cut = flushable();
      if (cut > 0) { out += hideStream(buf.slice(0, cut)); buf = buf.slice(cut); }
      if (buf.length > cap) { // a delimiter-free run longer than the buffer: suppress through its end
        out += hideStream(buf.slice(0, buf.length - Math.min(buf.length, 64))) + '[hidden]';
        buf = '';
        hush = true;
      }
      return out;
    },
    // Release a stalled tail (e.g. a prompt with no trailing newline) unless it could be a secret.
    drain() { if (hush || !buf || SUSPECT(buf)) return ''; const out = hideStream(buf); buf = ''; return out; },
    flush() { const out = hush ? '' : hideStream(buf); buf = ''; hush = false; return out; },
  };
  return self;
}
// Everything printed passes here: no key, no password in an address, no terminal codes, one line per value.
export function clean(value) {
  if (typeof value === 'string') return hide(value).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ');
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v)]));
  return value;
}

// The same for a text of several lines, like a handover or an answer. Its tabs stay: a Makefile, or a page of Go, is another one without them.
export const cleanLines = (text) => text.split('\n').map((l) => hide(l).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]+/g, ' ')).join('\n');

// Clean a whole text, THEN keep its last `size` characters — never the other way round, so a
// secret straddling the cut can't lose its prefix and slip through. For a handover or summary
// that is stored and passed on, not just shown.
export const cleanClip = (text, size) => { const c = cleanLines(text); return (c.length > size ? c.slice(c.length - size) : c).trim(); };

// A value that points at a key kept elsewhere, or stands in for one: ${TOKEN}, %TOKEN%, op://vault/item, /run/secrets/x, your-key.
const STANDS_IN = /your|example|changeme|placeholder|x{4,}/i;
const POINTS = /[$<{%]|^[a-z][\w+.-]*:\/\/|^[/~.]|\benv\b|your|example|changeme|placeholder|x{4,}/i;

// 'yes' for a known kind of key or a password for a server on the internet, 'maybe' when only the name says so, else null.
export function keyIn(value, name = '') {
  if (typeof value === 'string') {
    const known = new RegExp(KEY).exec(value);
    if (known && !STANDS_IN.test(known[0])) return 'yes';
    const address = new RegExp(`${ADDRESS}([^/:?\\s]+)`).exec(value);
    if (address && STANDS_IN.test(address[2])) return null;
    if (address) return /\.[a-z]{2,}$/i.test(address[3]) && !/\.(local|localhost|internal|test)$/i.test(address[3]) ? 'yes' : null;
    const flag = /^(--?[\w-]+)=(.+)$/.exec(value);
    if (flag) return keyIn(flag[2], flag[1]);
    const query = [...value.matchAll(/[?&]([\w-]*(?:key|token|secret))=([^&\s]+)/gi)];
    if (query.length) return query.some((q) => keyIn(q[2], q[1])) ? 'maybe' : null;
    const header = /^([\w-]+):\s*(.+)$/.exec(value);
    if (header && !name.includes(':')) return keyIn(header[2], `:${header[1]}`);
    const bare = value.replace(/^(Bearer|Basic|Token)\s+/i, '');
    const long = /(password|passwd)$/i.test(name) ? 8 : /(key|token|secret|authorization)$/i.test(name) ? 16 : Infinity;
    return bare.length >= long && /\d/.test(bare) && /[a-z]/i.test(bare) && !/\s|^[A-Z][A-Z0-9_]*$/.test(bare) && !POINTS.test(bare) ? 'maybe' : null;
  }
  if (!value || typeof value !== 'object') return null;
  const inside = Array.isArray(value)
    ? value.map((v, i) => keyIn(v, typeof v === 'string' && /^--?[\w-]+$/.test(value[i - 1]) ? value[i - 1] : name))
    : Object.entries(value).map(([k, v]) => keyIn(v, k));
  return inside.includes('yes') ? 'yes' : inside.includes('maybe') ? 'maybe' : null;
}

// The tables under one TOML key, like [mcp_servers.logs] and [mcp_servers.logs.env], with one-line tables read too.
export function tomlTables(text, key) {
  const out = {};
  let into = null;
  const plain = (v) => v.trim().replace(/^(["'])(.*)\1$/, '$2');
  for (const line of text.split(/\r?\n/)) {
    const h = /^\s*\[+([^\]]+)\]+\s*(#.*)?$/.exec(line);
    if (h) {
      const parts = (h[1].match(/"[^"]*"|'[^']*'|[^.\s]+/g) ?? []).map(plain);
      into = parts[0] === key && parts[1] ? (out[parts[1]] ??= {}) : null;
      for (const p of into ? parts.slice(2) : []) into = into[p] && typeof into[p] === 'object' ? into[p] : (into[p] = {});
      continue;
    }
    const kv = into && /^\s*("[^"]+"|[\w-]+)\s*=\s*(.+)$/.exec(line);
    if (kv) into[plain(kv[1])] = kv[2].trim().startsWith('{') ? Object.fromEntries([...kv[2].matchAll(/("[^"]+"|[\w-]+)\s*=\s*("[^"]*"|'[^']*'|[^,}\s]+)/g)].map((m) => [plain(m[1]), plain(m[2])])) : plain(kv[2]);
  }
  return out;
}

// An agent reads signs that a terminal doesn't show, so they are taken out. A joiner stays where a script or an emoji needs it.
export const seen = (t) => t.replace(/(?![\u200c\u200d\ufe0e\ufe0f])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2800]/gu, '')
  .replace(/([\ufe0e\ufe0f])[\ufe0e\ufe0f]+/g, '$1').replace(/(?<![\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}#*])[\u200c\u200d\ufe0e\ufe0f]|[\u200c\u200d](?![\p{L}\p{M}\p{Extended_Pictographic}])/gu, '').replace(/\s+/g, ' ').trim();
