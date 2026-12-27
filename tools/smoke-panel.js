// Panel smoke test.
//
//   node tools/smoke-panel.js aleks-time-and-topic-scraper.user.js
//
// `node --check` only parses, and an undefined reference is perfectly valid
// syntax -- that is how `monthRules is not defined` shipped and crashed the
// panel on every page load. This runs the real script against a stub DOM so the
// top-level paths actually EXECUTE, then asserts where each control ended up.
// It holds no student data and talks to nothing; it is a harness, not a scraper.
//
// Env: SEED_FINISHED=1 puts a finished run in storage, SEED_ACTIVE=1 makes it
// an active one. With a finished run the progress bar must be hidden; with an
// active one it must show, because that run resumes.

// Runs the real userscript against a stub DOM. The point is not to check layout
// -- it is to make every top-level code path EXECUTE, so an undefined reference
// (which `node --check` accepts as valid syntax) throws here instead of on the
// teacher's screen.
const fs = require('fs');

function mkNode(tag) {
  const n = {
    tagName: String(tag || '').toUpperCase(), nodeType: 1,
    children: [], childNodes: [], style: {}, dataset: {}, classList: null,
    attributes: {}, _text: '', value: '', checked: false, disabled: false,
    get className() { return this.attributes.class || ''; },
    set className(v) { this.attributes.class = v; },
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v); this.children = []; this.childNodes = []; },
    get innerHTML() { return this._html || ''; },
    set innerHTML(v) { this._html = String(v); },
    get firstChild() { return this.children[0] || null; },
    get parentNode() { return this._parent || null; },
    appendChild(c) { c._parent = this; this.children.push(c); this.childNodes.push(c); ALL.push(c); return c; },
    insertBefore(c) { return this.appendChild(c); },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    remove() { if (this._parent) this._parent.removeChild(this); },
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; },
    removeAttribute(k) { delete this.attributes[k]; },
    hasAttribute(k) { return k in this.attributes; },
    addEventListener() {}, removeEventListener() {},
    focus() {}, blur() {}, click() {}, scrollIntoView() {},
    setSelectionRange() {}, select() {},
    getBoundingClientRect() { return { top: 0, left: 0, width: 300, height: 200, right: 300, bottom: 200 }; },
    querySelector(sel) { return findIn(this, sel); },
    querySelectorAll(sel) { return findAllIn(this, sel); },
    closest() { return null; },
    matches() { return false; },
    get offsetWidth() { return 300; }, get offsetHeight() { return 200; },
  };
  n.classList = {
    _n: n, add() {}, remove() {}, toggle() {}, contains() { return false; },
  };
  return n;
}

const ALL = [];
function walk(root, out) {
  for (const c of root.children) { out.push(c); walk(c, out); }
  return out;
}
function idOf(sel) { const m = /^#([\w-]+)$/.exec(sel); return m && m[1]; }
function findIn(root, sel) { return findAllIn(root, sel)[0] || null; }
function findAllIn(root, sel) {
  const nodes = walk(root, []);
  const id = idOf(sel);
  if (id) return nodes.filter((n) => n.id === id);
  const cls = /^\.([\w-]+)$/.exec(sel);
  if (cls) return nodes.filter((n) => (n.attributes.class || '').split(/\s+/).indexOf(cls[1]) >= 0);
  const attr = /\[([\w-]+)([*^$]?=)"?([^\]"]*)"?\]/.exec(sel);
  if (attr) {
    return nodes.filter((n) => {
      const v = n.attributes[attr[1]];
      if (v == null) return false;
      if (attr[2] === '^=') return v.indexOf(attr[3]) === 0;
      if (attr[2] === '*=') return v.indexOf(attr[3]) >= 0;
      return v === attr[3];
    });
  }
  const tag = /^[a-zA-Z]+$/.test(sel) ? sel.toUpperCase() : null;
  if (tag) return nodes.filter((n) => n.tagName === tag);
  return [];
}

const doc = mkNode('html');
doc.head = doc.appendChild(mkNode('head'));
doc.body = doc.appendChild(mkNode('body'));
doc.documentElement = doc;
doc.createElement = (t) => mkNode(t);
doc.createElementNS = (ns, t) => mkNode(t);
doc.createTextNode = (t) => { const n = mkNode('#text'); n._text = String(t); return n; };
doc.createDocumentFragment = () => mkNode('#fragment');
doc.getElementById = (id) => walk(doc, []).filter((n) => n.id === id)[0] || null;
doc.querySelector = (s) => findIn(doc, s);
doc.querySelectorAll = (s) => findAllIn(doc, s);
doc.addEventListener = () => {};
doc.removeEventListener = () => {};
doc.activeElement = null;
doc.readyState = 'complete';

const store = {};
const win = {
  document: doc,
  location: { href: 'https://www-awu.aleks.com/alekscgi/x/Isl.exe/abc#/class/report/time-and-topic',
              hash: '#/class/report/time-and-topic', origin: 'https://www-awu.aleks.com' },
  history: { pushState() {}, replaceState() {}, state: null },
  localStorage: {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  },
  navigator: { userAgent: 'node', platform: 'node' },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addListener() {}, addEventListener() {} }),
  requestAnimationFrame: (f) => setTimeout(f, 0),
  setTimeout, clearTimeout, setInterval: () => 0, clearInterval,
  addEventListener() {}, removeEventListener() {},
  confirm: () => false, alert() {}, prompt: () => null,
  open: () => null, print() {}, scrollTo() {},
  devicePixelRatio: 1, innerWidth: 1280, innerHeight: 900,
  Date, Math, JSON, Blob: function () {}, URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
  MouseEvent: function MouseEvent(t, i) { Object.assign(this, i || {}); this.type = t; },
  KeyboardEvent: function KeyboardEvent(t, i) { Object.assign(this, i || {}); this.type = t; },
  Event: function Event(t, i) { Object.assign(this, i || {}); this.type = t; },
  MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; },
  console,
};
win.window = win;
win.self = win;
win.globalThis = win;

// init() waits for the report table before it builds anything, so the stub page
// has to look like the Time & Topic report.
const tbl = doc.body.appendChild(mkNode('table'));
tbl.setAttribute('data-testid', 'class-tnt-report-table');
const grp = doc.body.appendChild(mkNode('div'));
grp.setAttribute('data-testid', 'stm-class-tat-report-v2-time-period-toggle');

// Seed the exact state the bug reported: a run that FINISHED in some earlier page
// view, still sitting in storage. Without the boot reset the bar renders
// "3 of 3 done" on a page where nothing has been run.
if (process.env.SEED_FINISHED === '1') {
  store['aleks_tnt_state_v3'] = JSON.stringify({
    active: process.env.SEED_ACTIVE === '1', done: process.env.SEED_ACTIVE !== '1', jobIndex: 3, startedAt: Date.now() - 60000,
    jobs: [{ gran: 'month' }, { gran: 'month' }, { gran: 'month' }],
  });
}

const src = fs.readFileSync(process.argv[2], 'utf8');
const vm = require('vm');
const ctx = vm.createContext(win);
let failed = null;
try {
  vm.runInContext(src, ctx, { filename: 'userscript', timeout: 20000 });
} catch (e) {
  failed = e;
}

// init() awaits waitFor(), which resolves on a later tick. Give it room.
setTimeout(() => {
  if (failed) {
    console.log('FAIL  threw while loading: ' + failed.message);
    if (/is not defined/.test(failed.message)) console.log(failed.stack.split('\n').slice(0, 4).join('\n'));
    process.exit(1);
  }
  const panel = doc.getElementById('aleks-tnt-panel');
  if (!panel) { console.log('FAIL  no panel was built'); process.exit(1); }
  const nodes = walk(panel, []);
  console.log('PASS  panel built, ' + nodes.length + ' nodes');

  // Sections are <fieldset>, titled by their <legend>. Walking them is how we
  // prove a control moved: the question is never "does the button exist" but
  // "which section is it in".
  const titleOf = (fsEl) => {
    const lg = walk(fsEl, []).filter((n) => n.tagName === 'LEGEND')[0];
    return lg ? walk(lg, []).map((n) => n._text).filter(Boolean).join('') : '?';
  };
  const sections = walk(panel, []).filter((n) => n.tagName === 'FIELDSET');
  console.log('PASS  ' + sections.length + ' sections');
  let problems = 0;
  for (const sec of sections) {
    const title = titleOf(sec);
    const inside = walk(sec, []);
    const btns = inside.filter((n) => n.tagName === 'BUTTON' && n._text && n.tagName !== 'LEGEND')
      .map((b) => walk(b, []).map((x) => x._text).filter(Boolean).join('') || b._text)
      .filter((t) => t && t !== title);
    const hasList = inside.some((n) => n.id === 'tnt-class-list');
    const names = inside.filter((n) => (n.attributes.class || '').includes('tnt-class-name-in'));
    console.log('      [' + title + '] ' + (btns.join(' | ') || '(no buttons)') +
      (hasList ? '   <-- class list' : '') + (names.length ? '  (' + names.length + ' name fields)' : ''));
    if (title === 'Run' && (btns.indexOf('Find classes') >= 0 || hasList)) {
      console.log('FAIL  class detection is still in Run'); problems++;
    }
    if (title === 'Class' && !hasList) { console.log('FAIL  class list is not in Class'); problems++; }
    if (title === 'Run' && btns.indexOf('Start fresh') < 0) {
      console.log('FAIL  Start fresh missing from Run'); problems++;
    }
  }

  // The stale progress bar: seed a finished run, reload, and the bar must hide.
  const wrap = doc.getElementById('aleks-tnt-progress');
  console.log(wrap && wrap.style.display === 'none'
    ? 'PASS  progress bar hidden on a page with no run'
    : 'FAIL  progress bar visible with nothing running (display=' +
      (wrap ? JSON.stringify(wrap.style.display) : 'no element') + ')');
  if (!(wrap && wrap.style.display === 'none')) problems++;

  process.exit(problems ? 1 : 0);
}, 2500);
