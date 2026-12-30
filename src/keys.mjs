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
const ANSI = /\x1b\[[0-9;:?]*[ -/]*[@-~]/g; // the colon is the ITU-T SGR form, e.g. \x1b[38:2:255:0:0m
export const hideStream = (text) => {
  const codes = [];
  const marked = text.replace(ANSI, (s) => { codes.push(s); return '\x00'; });
  let i = 0;
  return hide(marked).replace(/\x00/g, () => codes[i++] ?? '');
};

// A NAMED trigger (Bearer, --api-key=, token:) that sits right before the trailing token, so the
// two are held and released together — `hide` needs the prefix to recognise the value. Every
// quantifier is bounded, so a long delimiter-free run can't make this backtrack (it runs on each
// push, in the desktop main process).
const PREFIX = /(?:\bBearer\s+|\bBasic\s+|--?[\w-]{0,80}(?:key|token|secret|password)["']?[\s=,]*["']?|[\w-]{0,60}(?:key|token|secret|password)["']?\s*[=:]\s*["']?)$/i;
// A bare keyword whose value has not arrived yet (operator still to come): hold it.
const KEYWORD = /(?:\bBearer|\bBasic|["']?(?:api[-_]?key|access[-_]?token|key|token|secret|password|authorization)["']?)[\s:=]{0,4}$/i;
// An address authority still being typed — scheme://[user[:pass]] with no '@' yet.
const AUTHORITY = /[a-z][\w+.-]{0,40}:\/\/[^\s@]{0,400}$/i;
// The trailing token could be the start of a known key scheme (anchored, so "task"/"asks" don't match).
const SCHEME = /^(sk[-_]|sk$|gh[pousr]?_?|github_?p?|xox[abprs]?-?|AKIA?|AIza?|glpat-?)/;
const ANSIY = /\x1b\[[0-9;:?]*[ -/]*[@-~]/y; // sticky, to walk ANSI sequences without O(n^2) slicing
const DELIM1 = /[\s\x00-\x1f\x7f-\x9f"',]/;
const lastTokenOf = (s) => { let i = s.length; while (i > 0 && !DELIM1.test(s[i - 1])) i -= 1; return s.slice(i); }; // backward scan, not a `*$` regex that backtracks O(n^2) on a trailing delimiter
// Could this trailing text still be the start of a secret? Then keep holding it even when idle. A
// keyword or scheme ANYWHERE in the held tail means a value may still be arriving after it, so the
// test is containment, not end-anchored: the anchored form would release `token: abc` before `def…`.
const SUSPECT = (s) => { const flat = s.replace(ANSI, ''); return /sk-|sk_live_|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|AIza|glpat-|key|token|secret|password|bearer|basic|authorization/i.test(flat) || AUTHORITY.test(flat) || SCHEME.test(lastTokenOf(flat)) || (flat.length >= 12 && /\d/.test(flat)); };

// Boundary-safe streaming redaction. Recognised secrets have no upper bound but a value runs
// until whitespace, a quote, a comma, or a control char. This releases everything up to the last
// safe point and holds the rest: the still-growing trailing token, any NAMED prefix or bare
// keyword before it, and an address authority not yet closed by '@' — all judged on an
// ANSI-stripped view, so a colour code between a keyword and its value can't split them. On a
// delimiter-free run past `cap` it suppresses rather than leak. `drain()` flushes a stalled tail
// that cannot be a secret. Use this for any stream (a PTY, a tailed log); `hide`/`clean` are for
// a whole string you already hold.
export function redactor(cap = 1 << 16) {
  let buf = '';
  let hush = false; // inside an oversized delimiter-free run being suppressed
  const delim = /[\s\x00-\x1f\x7f-\x9f"',]/;
  const flushable = () => { // the original-string index up to which buf is safe to release
    // Strip ANSI sequences for the boundary logic, keeping a map from stripped index to original.
    // Built in runs (not char-by-char) so a long line stays O(n), never O(n^2).
    const parts = []; const map = [];
    for (let i = 0; i < buf.length;) {
      if (buf[i] === '\x1b') { ANSIY.lastIndex = i; if (ANSIY.exec(buf)) { i = ANSIY.lastIndex; continue; } }
      let j = i + 1; while (j < buf.length && buf[j] !== '\x1b') j += 1;
      parts.push(buf.slice(i, j)); for (let k = i; k < j; k += 1) map.push(k); i = j;
    }
    map.push(buf.length); // sentinel for a cut at the very end
    const flat = parts.join('');
    let cut = flat.length - lastTokenOf(flat).length; // the trailing token is always held
    const look = (re, from) => { const base = Math.max(0, from - 300); const m = re.exec(flat.slice(base, from)); return m ? base + m.index : -1; };
    for (const c of [look(PREFIX, cut), look(KEYWORD, cut), look(AUTHORITY, flat.length)]) if (c >= 0) cut = Math.min(cut, c);
    let orig = map[Math.max(0, Math.min(cut, flat.length))];
    const dangling = /\x1b(\[[0-9;?]*[ -/]*)?$/.exec(buf); // an incomplete ANSI sequence at the end: hold it whole for the next chunk
    if (dangling && orig > dangling.index) orig = dangling.index;
    return orig;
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
  if (typeof value === 'string') return hide(value.replace(ANSI, '\x00')).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' '); // collapse ANSI first, else hide's \b misses a coloured key
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v)]));
  return value;
}

// The same for a text of several lines, like a handover or an answer. Its tabs stay: a Makefile, or a page of Go, is another one without them.
export const cleanLines = (text) => text.split('\n').map((l) => hide(l.replace(ANSI, '\x00')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]+/g, ' ')).join('\n');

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
