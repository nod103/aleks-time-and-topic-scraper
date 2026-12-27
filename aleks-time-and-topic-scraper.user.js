// ==UserScript==
// @name         ALEKS Time & Topic Scraper
// @namespace    https://github.com/nod103/aleks-time-and-topic-scraper
// @version      2.3.0
// @description  Scrape time and topics learned per student from the ALEKS Class Time & Topic report by month, week or day, then export CSV.
// @author       CDSD
// @homepageURL  https://github.com/nod103/aleks-time-and-topic-scraper
// @updateURL    https://raw.githubusercontent.com/nod103/aleks-time-and-topic-scraper/main/aleks-time-and-topic-scraper.user.js
// @downloadURL  https://raw.githubusercontent.com/nod103/aleks-time-and-topic-scraper/main/aleks-time-and-topic-scraper.user.js
// @match        https://*.aleks.com/*
// @include      https://www-awu.aleks.com/*
// @run-at       document-idle
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_setClipboard
// @noframes
// ==/UserScript==

/* eslint-disable no-console */
(function () {
  'use strict';

  // ===========================================================================
  // Storage shim
  // ---------------------------------------------------------------------------
  // Tampermonkey always has GM_setValue. The iOS "Userscripts" app has it only in
  // recent builds, so we mirror into localStorage and read whichever answers.
  // ===========================================================================
  const KEY_STATE = 'aleks_tnt_state_v3';
  const KEY_DATA = 'aleks_tnt_data_v3';
  const KEY_DATA_V2 = 'aleks_tnt_data_v2'; // migrated on first read
  const KEY_PREFS = 'aleks_tnt_prefs_v3';

  const store = {
    get(key, dflt) {
      let raw = null;
      try { if (typeof GM_getValue === 'function') raw = GM_getValue(key, null); } catch (e) { /* ignore */ }
      if (raw == null) { try { raw = localStorage.getItem(key); } catch (e) { /* ignore */ } }
      if (raw == null) return dflt;
      try { return JSON.parse(raw); } catch (e) { return dflt; }
    },
    set(key, val) {
      const raw = JSON.stringify(val);
      try { if (typeof GM_setValue === 'function') GM_setValue(key, raw); } catch (e) { /* ignore */ }
      try { localStorage.setItem(key, raw); } catch (e) { /* ignore */ }
    },
    del(key) {
      try { if (typeof GM_deleteValue === 'function') GM_deleteValue(key); } catch (e) { /* ignore */ }
      try { localStorage.removeItem(key); } catch (e) { /* ignore */ }
    },
  };

  // ===========================================================================
  // Utilities
  // ===========================================================================
  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
  const GRANS = ['month', 'week', 'day'];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const pad2 = (n) => String(n).padStart(2, '0');
  const daysInMonth = (y, m) => new Date(y, m, 0).getDate();
  const monthKey = (y, m) => `${y}-${pad2(m)}`;
  const absMonth = (y, m) => y * 12 + (m - 1);
  const fromAbs = (a) => ({ y: Math.floor(a / 12), m: (a % 12) + 1 });
  const iso = (d) => `${d.y}-${pad2(d.m)}-${pad2(d.d)}`;
  const utc = (d) => Date.UTC(d.y, d.m - 1, d.d);
  const dayGap = (a, b) => Math.abs(utc(a) - utc(b)) / 86400000;

  function speedScale() {
    return ({ slow: 2.0, normal: 1.0, fast: 0.5 })[prefs().speed] || 1.0;
  }

  /**
   * Jittered pause. Every wait in a run goes through here, so the pace can be
   * shifted from one preference and no two runs share a timing fingerprint.
   * Occasionally adds a longer "read the screen" pause.
   */
  async function jitter(lo, hi) {
    const s = speedScale();
    let ms = rnd(Math.round(lo * s), Math.round(hi * s));
    if (Math.random() < 0.07) ms += rnd(400, 1600);
    await sleep(ms);
  }

  function log(msg, kind) {
    console.log('[ALEKS-TNT]', msg);
    const box = document.getElementById('aleks-tnt-log');
    if (!box) return;
    const div = document.createElement('div');
    div.className = 'tnt-log-line' + (kind ? ' tnt-' + kind : '');
    div.textContent = `${new Date().toLocaleTimeString()}  ${msg}`;
    box.appendChild(div);
    while (box.childElementCount > 300) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  /** Poll until fn() is truthy or we time out. Returns the value, or null. */
  async function waitFor(fn, timeoutMs, stepMs) {
    const t0 = Date.now();
    const step = stepMs || 200;
    for (;;) {
      let v = null;
      try { v = fn(); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() - t0 > (timeoutMs || 15000)) return null;
      await sleep(step);
    }
  }

  // ===========================================================================
  // Preferences
  // ===========================================================================
  /**
   * The school year that contains `now`: August through June.
   * From August onward the year starts in the current calendar year; from
   * January to July we are still inside the year that began last August.
   */
  function schoolYearDefaults(now) {
    const d = now || new Date();
    const startYear = (d.getMonth() + 1) >= 8 ? d.getFullYear() : d.getFullYear() - 1;
    return { startMonth: 8, startYear, endMonth: 6, endYear: startYear + 1 };
  }

  /**
   * Roll the stored range over when a new school year begins.
   * Called at startup. Only touches the range while the user has not set one
   * themselves, and clears the month ticks, whose "YYYY-MM" keys belong to the
   * old year.
   */
  function syncSchoolYear() {
    const stored = store.get(KEY_PREFS, {});
    if (stored.rangeSetByUser) return;
    const sy = schoolYearDefaults();
    if (stored.autoYearKey === sy.startYear) return;
    setPrefs(Object.assign({}, sy, { autoYearKey: sy.startYear, selected: null }));
    log(`Defaulting to the ${sy.startYear}\u2013${sy.endYear} school year ` +
        `(August ${sy.startYear} \u2013 June ${sy.endYear}).`);
  }

  function prefs() {
    const stored = store.get(KEY_PREFS, {});
    const sy = schoolYearDefaults();
    const merged = Object.assign({
      speed: 'normal',
      batchMonths: 3,
      skipJuly: true,
      startMonth: sy.startMonth,
      startYear: sy.startYear,
      endMonth: sy.endMonth,
      endYear: sy.endYear,
      rangeSetByUser: false,
      autoYearKey: null,
      selected: null,           // ["YYYY-MM"], or null meaning "all in range"
      granularities: ['month'], // any of month / week / day
      pivotGran: 'month',
      pivotMetric: 'learned',
      monthlyQuota: 32,         // topics expected per month for the gradebook
      carrySurplus: false,      // surpluses do NOT bank: only debt rolls forward
      markingPeriods: '',       // one per line: Name, start, end[, target]
      applySelector: '',        // manual override for the dialog's confirm button
      theme: 'auto',            // auto / light / dark
      collapsed: false,
      sections: {},             // key -> true when open; absent means closed
      aliases: {},              // class code -> friendly label, e.g. "Period 4"
      pos: null,                // {left, top}, persisted across reloads
    }, stored);
    // While the user has not pinned a range, the school year is COMPUTED rather
    // than remembered, so a stored August 2026 cannot outlive its year.
    if (!merged.rangeSetByUser) Object.assign(merged, sy);
    return merged;
  }
  function setPrefs(patch) {
    const next = Object.assign(prefs(), patch);
    store.set(KEY_PREFS, next);
    return next;
  }

  // ===========================================================================
  // ALEKS selectors, in one place so an upstream UI change is a one-line fix.
  // ===========================================================================
  const SEL = {
    periodGroup: '[data-testid="stm-class-tat-report-v2-time-period-toggle"]',
    period: (g) =>
      `[data-testid="stm-class-tat-report-v2-time-period-toggle-button-time-period-${g}"]`,
    filterButton: '[data-testid="stm-class-tat-report-v2-button-show-dialog"]',
    dialog: '[role="dialog"]',
    part: (which, i) =>
      `[data-testid="stm-class-tnt-date-picker-range-${which}-date-spinbutton-date-${i}"]`,
    calIcon: (which) =>
      `[data-testid="stm-class-tnt-date-picker-range-${which}-date-calendar-icon-button"]`,
    calGrid: (which) => `#stm-class-tnt-date-picker-range-${which}-date-calendar`,
    calLabel: (which) => `#stm-class-tnt-date-picker-range-${which}-date-month-year-label`,
    calPrev: (which) => `[data-testid="stm-class-tnt-date-picker-range-${which}-date-prev-month"]`,
    calNext: (which) => `[data-testid="stm-class-tnt-date-picker-range-${which}-date-next-month"]`,
    calSave: (which) => `[data-testid="stm-class-tnt-date-picker-range-${which}-date-save-button"]`,
    calCancel: (which) =>
      `[data-testid="stm-class-tnt-date-picker-range-${which}-date-cancel-button"]`,
    /**
     * A specific day cell. The testid suffix is exactly
     * `new Date(y, m-1, d).toDateString()`, e.g. "Tue Dec 01 2026".
     */
    calDay: (which, y, m, d) =>
      `[data-testid="stm-class-tnt-date-picker-range-${which}-date-` +
      `${new Date(y, m - 1, d).toDateString()}"]`,
    table: '[data-testid="class-tnt-report-table"]',
    bodyRow: '[data-testid="class-tnt-report-table-table-body-row"]',
    nameLink: '[data-testid="stm-tat-report-table-name-cell-link-button"]',
    breadcrumb: '[data-testid="stm-breadcrumb-element-class-link-button"]',
    results: '#class-tnt_container .results-container',
  };

  /** The report lives behind a hash route; only mount the panel there. */
  const ROUTE_RE = /#\/class\/report\/time-and-topic/i;
  const onReportRoute = () => ROUTE_RE.test(location.hash || location.href);

  // ===========================================================================
  // Class identity
  // ---------------------------------------------------------------------------
  // Display names repeat across sections ("Algebra 1B" twice), so the class code
  // is the identity and the name is only a label. The code's markup carries no
  // distinguishing class -- `aleks-typography three body primary resize` is
  // shared with the class name and the breadcrumb -- so we match on its text.
  // ===========================================================================
  const CODE_RE = /Class\s*Code\s*:?\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})/i;

  // The code is the storage key, so it is never editable: a typo would merge two
  // sections' data under one identity. Only the label is user-settable.
  function detectClassCode() {
    const nodes = $$('div.aleks-typography, span, p, h1, h2, h3')
      .filter((n) => !n.closest('#aleks-tnt-panel') && !n.closest('table'));
    for (const n of nodes) {
      const m = (n.textContent || '').match(CODE_RE);
      if (m) return m[1].toUpperCase();
    }
    const m2 = ((document.body && document.body.textContent) || '').match(CODE_RE);
    return m2 ? m2[1].toUpperCase() : '';
  }

  function detectClassName() {
    const bc = $(SEL.breadcrumb);
    if (bc && (bc.textContent || '').trim()) return bc.textContent.trim();
    const bt = $('.breadcrumb-button-text');
    if (bt && bt.textContent.trim()) return bt.textContent.trim();
    const cands = $$('div.aleks-typography.three.body.primary.resize').filter((d) => {
      const t = (d.textContent || '').trim();
      return t && !CODE_RE.test(t) && !d.closest('table') &&
        !d.closest('.aleks-legend') && !d.closest('#aleks-tnt-panel');
    });
    return cands.length ? cands[0].textContent.trim() : '';
  }

  const classId = () => detectClassCode() || detectClassName() || '(unknown class)';

  const aliasFor = (code) => (prefs().aliases || {})[code] || '';

  function setAlias(code, label) {
    if (!code) return;
    const next = Object.assign({}, prefs().aliases || {});
    if (label) next[code] = label; else delete next[code];
    setPrefs({ aliases: next });
  }

  /**
   * The human label for a class. Resolved at EXPORT time rather than baked into
   * each row, so renaming a section updates every past row's ClassName too.
   */
  const displayName = (code, fallback) => aliasFor(code) || fallback || '';

  // ===========================================================================
  // Interaction helpers
  // ===========================================================================
  /**
   * Click the way a mouse would. A bare .click() works on most of these buttons,
   * but leading with pointer/mouse events keeps React's synthetic handlers and
   * any :active styling behaving normally, and it costs nothing.
   */
  function humanClick(el) {
    try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * (0.3 + Math.random() * 0.4);
    const y = r.top + r.height * (0.3 + Math.random() * 0.4);
    // No `view` here on purpose. In a userscript sandbox (Tampermonkey, and the
    // iOS Userscripts app) `window` is a wrapper, not a real Window, and
    // UIEventInit rejects it: "Failed to convert value to 'Window'". React does
    // not read view on these handlers, so omitting it costs nothing.
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y };
    const pOpts = Object.assign({ pointerId: 1, isPrimary: true, pointerType: 'mouse' }, opts);
    try { el.dispatchEvent(new PointerEvent('pointerover', pOpts)); } catch (e) { /* ignore */ }
    el.dispatchEvent(new MouseEvent('mouseover', opts));
    try { el.dispatchEvent(new PointerEvent('pointerdown', pOpts)); } catch (e) { /* ignore */ }
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    try { el.focus(); } catch (e) { /* ignore */ }
    try { el.dispatchEvent(new PointerEvent('pointerup', pOpts)); } catch (e) { /* ignore */ }
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.dispatchEvent(new MouseEvent('click', opts));
  }

  function pressKey(el, key) {
    const init = { key, code: key, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // ===========================================================================
  // Step 1 — the Day / Week / Month period toggle
  // ===========================================================================
  async function ensurePeriod(gran) {
    const btn = await waitFor(() => $(SEL.period(gran)), 20000);
    if (!btn) throw new Error(`Could not find the "${gran}" period button.`);
    if (btn.getAttribute('aria-checked') === 'true') return;
    log(`Selecting the ${gran} period…`);
    await jitter(250, 700);
    humanClick(btn);
    const ok = await waitFor(() => {
      const b = $(SEL.period(gran));
      return b && b.getAttribute('aria-checked') === 'true';
    }, 10000);
    if (!ok) throw new Error(`The ${gran} period did not become selected.`);
    await jitter(600, 1400);
  }

  // ===========================================================================
  // Step 2 — the date range dialog
  // ===========================================================================
  async function openFilterDialog() {
    if ($(SEL.part('start', 0))) return true;
    const btn = await waitFor(() => $(SEL.filterButton), 20000);
    if (!btn) throw new Error('Could not find the filter button.');
    log('Opening the filter dialog…');
    await jitter(200, 600);
    humanClick(btn);
    if (!await waitFor(() => $(SEL.part('start', 0)), 12000)) {
      throw new Error('The filter dialog did not open.');
    }
    await jitter(300, 900);
    return true;
  }

  /** Read what a date field currently shows, from its three spinbuttons. */
  function readDateField(which) {
    const g = (i) => {
      const el = $(SEL.part(which, i));
      return el ? Number(el.getAttribute('aria-valuenow')) : NaN;
    };
    return { m: g(0), d: g(1), y: g(2) };
  }

  const dateMatches = (got, want) => got.y === want.y && got.m === want.m && got.d === want.d;

  /** Parse the calendar popup header, e.g. "December 2026". */
  function parseCalHeader(which) {
    const el = $(SEL.calLabel(which));
    if (!el) return null;
    const m = (el.textContent || '').trim().match(/^([A-Za-z]+)\s+(\d{4})$/);
    if (!m) return null;
    const idx = MONTH_NAMES.findIndex((n) => n.toLowerCase() === m[1].toLowerCase());
    return idx < 0 ? null : { m: idx + 1, y: Number(m[2]) };
  }

  /**
   * Set one end of the range through the calendar popup.
   *
   * This is the path ALEKS honours: typing into the spinbuttons can move the
   * display without committing a selection, whereas picking a day and pressing
   * Save does. Each day cell carries an exact testid built from
   * Date.toDateString(), so the target is addressed directly.
   */
  async function setDateViaCalendar(which, target) {
    if (dateMatches(readDateField(which), target)) return true;

    const icon = $(SEL.calIcon(which));
    if (!icon) throw new Error(`No calendar button for the ${which} date.`);
    await jitter(150, 450);
    humanClick(icon);

    if (!await waitFor(() => $(SEL.calGrid(which)), 10000)) {
      throw new Error(`The ${which} date calendar did not open.`);
    }
    await jitter(200, 550);

    // Walk to the target month: one click per month, bounded at 90 so a stuck
    // header cannot loop forever.
    const wantAbs = absMonth(target.y, target.m);
    for (let i = 0; i < 90; i++) {
      const cur = parseCalHeader(which);
      if (!cur) throw new Error(`Could not read the ${which} calendar header.`);
      const delta = wantAbs - absMonth(cur.y, cur.m);
      if (delta === 0) break;
      const nav = $(delta > 0 ? SEL.calNext(which) : SEL.calPrev(which));
      if (!nav) throw new Error(`No month navigation in the ${which} calendar.`);
      humanClick(nav);
      await jitter(110, 300);
    }
    const header = parseCalHeader(which);
    if (!header || absMonth(header.y, header.m) !== wantAbs) {
      throw new Error(`The ${which} calendar would not reach ` +
        `${MONTH_NAMES[target.m - 1]} ${target.y}.`);
    }

    // The same testid also appears in the neighbouring month's grid as a greyed
    // "prev-next-month-date-cell", so prefer the in-month cell.
    const cells = $$(SEL.calDay(which, target.y, target.m, target.d));
    const cell = cells.find((c) => !c.classList.contains('prev-next-month-date-cell')) || cells[0];
    if (!cell) throw new Error(`Day cell ${iso(target)} not found in the ${which} calendar.`);
    await jitter(150, 420);
    humanClick(cell);
    await jitter(200, 550);

    const save = $(SEL.calSave(which));
    if (!save) throw new Error(`No Save button in the ${which} calendar.`);
    humanClick(save);
    await waitFor(() => !$(SEL.calGrid(which)), 8000);
    await jitter(250, 700);

    return dateMatches(readDateField(which), target);
  }

  /** One spinbutton, as a fallback. Verified by reading aria-valuenow back. */
  async function setDatePart(el, target, width) {
    if (!el) return false;
    const current = () => Number(el.getAttribute('aria-valuenow'));
    if (current() === target) return true;
    try { el.focus(); } catch (e) { /* ignore */ }
    await jitter(60, 180);
    for (const ch of String(target).padStart(width, '0')) {
      const n = Number(ch);
      const init = { key: ch, code: 'Digit' + ch, keyCode: 48 + n, which: 48 + n,
        bubbles: true, cancelable: true };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      await jitter(50, 150);
    }
    await jitter(80, 220);
    if (current() === target) return true;
    for (let i = 0, span = width === 4 ? 24 : 40; i < span; i++) {
      const now = current();
      if (now === target) return true;
      if (!Number.isFinite(now)) break;
      pressKey(el, now < target ? 'ArrowUp' : 'ArrowDown');
      await jitter(25, 70);
    }
    return current() === target;
  }

  /**
   * Typing fallback. Year, then month, then day: changing the month clamps the
   * day (Dec 31 -> Feb 28), and a leap-year Feb 29 depends on the year.
   */
  async function setDateByTyping(which, target) {
    for (const [i, val, width] of [[2, target.y, 4], [0, target.m, 2], [1, target.d, 2]]) {
      const el = $(SEL.part(which, i));
      if (!el) return false;
      if (!await setDatePart(el, val, width)) return false;
    }
    return dateMatches(readDateField(which), target);
  }

  /** Fill both ends of the range, verifying each. */
  async function setDateRange(start, end) {
    for (const [which, target] of [['start', start], ['end', end]]) {
      let ok = false;
      try {
        ok = await setDateViaCalendar(which, target);
      } catch (e) {
        log(`Calendar path failed for the ${which} date (${e.message}) — typing instead.`, 'warn');
        const cancel = $(SEL.calCancel(which));
        if (cancel) { humanClick(cancel); await jitter(200, 500); }
      }
      if (!ok) ok = await setDateByTyping(which, target);
      if (!ok) {
        const got = readDateField(which);
        throw new Error(`Could not set the ${which} date to ${iso(target)} — ` +
          `the field reads ${pad2(got.m)}/${pad2(got.d)}/${got.y}.`);
      }
    }
    log(`Range set to ${iso(start)} – ${iso(end)}`);
    await jitter(300, 800);
  }

  /**
   * Press the dialog's confirm button.
   * The date popups revealed the convention ("…-save-button" / "…-cancel-button"),
   * so we try that first, excluding date-picker testids so the calendar's own
   * Save is never mistaken for this one. Text scoring is the backstop.
   */
  async function applyDialog() {
    const p = prefs();
    const root = $(SEL.dialog) ||
      ($('.dialog-body') && $('.dialog-body').parentElement) || document;
    let btn = p.applySelector ? ($(p.applySelector, root) || $(p.applySelector)) : null;

    if (!btn) {
      btn = $$('[data-testid$="-save-button"], [data-testid$="-apply-button"], ' +
        '[data-testid$="-submit-button"]', root)
        .find((b) => !/date-picker/i.test(b.getAttribute('data-testid') || '')) || null;
    }
    if (!btn) {
      const scored = $$('button', root).map((b) => {
        const txt = (b.textContent || '').trim().toLowerCase();
        const tid = (b.getAttribute('data-testid') || '').toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').toLowerCase();
        if (/close|cancel|reset|clear/.test(`${txt} ${tid} ${aria}`)) return null;
        let score = 0;
        if (/^(apply|apply filters?|save|done|submit|update|show results)$/.test(txt)) score += 10;
        if (/apply|submit|save|confirm/.test(tid)) score += 6;
        if (/apply|submit|save|done/.test(txt)) score += 3;
        return score ? { b, score } : null;
      }).filter(Boolean).sort((a, b) => b.score - a.score);
      if (scored.length) btn = scored[0].b;
    }

    if (btn) {
      log('Applying the filter…');
      await jitter(200, 600);
      humanClick(btn);
    } else {
      log('No Apply button matched — pressing Enter on the date field.', 'warn');
      const el = $(SEL.part('end', 2));
      if (el) { el.focus(); pressKey(el, 'Enter'); }
    }
    await waitFor(() => !$(SEL.part('start', 0)), 8000);
    await jitter(700, 1600);
  }

  // ===========================================================================
  // Step 3 — read the table
  // ---------------------------------------------------------------------------
  // The same header shape serves all three views. The first typography div is a
  // label ("Month Total", "Sun"); the SECOND is the date spec:
  //
  //   month  "12/01 - 12/31"   aria-label "December 1 - December 31"
  //   week   "12/13 - 12/19"
  //   day    "12/13"           aria-label "December 13"
  //
  // No year appears anywhere, so years are assigned by walking the columns in
  // order from the requested start and bumping whenever the month goes
  // backwards (12/27, 12/28, ... 01/02 increments exactly once).
  // ===========================================================================
  const RANGE_RE = /^(\d{1,2})\/(\d{1,2})\s*[-\u2013]\s*(\d{1,2})\/(\d{1,2})$/;
  const SINGLE_RE = /^(\d{1,2})\/(\d{1,2})$/;

  /** Raw period columns, in display order, before years are assigned. */
  function rawColumns() {
    const table = $(SEL.table);
    if (!table) return [];
    return $$('thead th[id^="column-header-"]', table).map((th) => {
      const tail = th.id.replace('column-header-', '');
      if (/^(name|totalTimeAleks|totalTimeRange)$/.test(tail)) return null;
      const divs = $$('.aleks-typography', th);
      const texts = divs.map((d) => (d.textContent || '').trim());
      const spec = texts.find((t) => RANGE_RE.test(t) || SINGLE_RE.test(t));
      if (!spec) return null;
      const label = texts.find((t) => t && t !== spec) || '';
      const dowLabel = divs
        .map((d) => d.getAttribute('aria-label') || '')
        .find((a) => /^(Sun|Mon|Tues|Wednes|Thurs|Fri| Satur|Satur)day$/.test(a)) || '';
      let r = spec.match(RANGE_RE);
      if (r) {
        return { id: th.id, spec, label, dowLabel,
          sm: Number(r[1]), sd: Number(r[2]), em: Number(r[3]), ed: Number(r[4]) };
      }
      r = spec.match(SINGLE_RE);
      return { id: th.id, spec, label, dowLabel,
        sm: Number(r[1]), sd: Number(r[2]), em: Number(r[1]), ed: Number(r[2]) };
    }).filter(Boolean);
  }

  /**
   * Attach calendar years to the raw columns, starting from the year of the
   * requested range start.
   */
  function datedColumns(startYear) {
    const raw = rawColumns();
    let year = startYear;
    let prevMonth = null;
    return raw.map((c) => {
      if (prevMonth != null && c.sm < prevMonth) year += 1;
      prevMonth = c.sm;
      const start = { y: year, m: c.sm, d: c.sd };
      // A period can straddle New Year: "12/27 - 01/02".
      const endYear = c.em < c.sm ? year + 1 : year;
      const end = { y: endYear, m: c.em, d: c.ed };
      return Object.assign({}, c, { start, end });
    });
  }

  function parseTopics(td) {
    const labelled = $$('[aria-label]', td)
      .map((d) => d.getAttribute('aria-label') || '')
      .find((s) => /learned/i.test(s));
    if (labelled) {
      const m = labelled.match(/(\d+)\s*learned\s*(\d+)\s*attempted/i);
      if (m) return { learned: Number(m[1]), attempted: Number(m[2]) };
      const only = labelled.match(/(\d+)\s*learned/i);
      if (only) return { learned: Number(only[1]), attempted: null };
    }
    const m2 = (td.textContent || '').match(/\((\d+)\s*\/\s*(\d+)\)/);
    return m2 ? { learned: Number(m2[1]), attempted: Number(m2[2]) }
              : { learned: null, attempted: null };
  }

  function parseTime(td) {
    const txts = $$('.aleks-typography', td).map((d) => (d.textContent || '').trim());
    return txts.find((s) => /^\d+h(\s*\d+m)?$|^\d+m(\s*\d+s)?$|^\d+s$/.test(s)) || null;
  }

  /** "5h 26m" -> 326 minutes. null for no-data cells. */
  function timeToMinutes(t) {
    if (!t) return null;
    let mins = 0;
    const h = t.match(/(\d+)\s*h/); if (h) mins += Number(h[1]) * 60;
    const m = t.match(/(\d+)\s*m/); if (m) mins += Number(m[1]);
    const s = t.match(/(\d+)\s*s/); if (s) mins += Number(s[1]) / 60;
    return Math.round(mins * 100) / 100;
  }

  /**
   * Confirm the rendered columns are the ones we asked for.
   *
   * For month view the mapping is strict: one column per requested month. For
   * week and day the server decides the boundaries (weeks align to Sunday), so
   * we only require the span to line up within a week at each end.
   */
  function validateColumns(cols, batch, gran, want) {
    if (!cols.length) throw new Error('No period columns found in the table header.');
    if (gran === 'month') {
      for (let i = 0; i < Math.min(cols.length, batch.length); i++) {
        if (cols[i].start.m !== batch[i].m) {
          throw new Error(`Column ${i + 1} shows month ${cols[i].start.m} but ` +
            `${batch[i].m} was requested — stopping rather than mislabel data.`);
        }
      }
      if (cols.length !== batch.length) {
        log(`Note: ${cols.length} month column(s) for ${batch.length} requested.`, 'warn');
      }
      return;
    }
    const first = cols[0].start;
    const last = cols[cols.length - 1].end;
    if (dayGap(first, want.start) > 7 || dayGap(last, want.end) > 7) {
      throw new Error(`Columns span ${iso(first)}–${iso(last)} but ` +
        `${iso(want.start)}–${iso(want.end)} was requested.`);
    }
  }

  /** Scrape the visible table. */
  function scrapeTable(cls, batch, gran, want) {
    const table = $(SEL.table);
    if (!table) throw new Error('Report table not found.');
    const cols = datedColumns(want.start.y);
    validateColumns(cols, batch, gran, want);

    const out = [];
    for (const tr of $$(SEL.bodyRow, table)) {
      const nameEl = $(SEL.nameLink, tr) || $('[role="rowheader"]', tr);
      const student = nameEl ? (nameEl.textContent || '').trim() : '';
      if (!student) continue;
      const totalTd = $('td.column-totalTimeAleks', tr);
      const totalAleks = totalTd ? parseTime(totalTd) : null;
      const tds = $$('td', tr);

      for (const col of cols) {
        const td = tds.find((c) => (c.getAttribute('headers') || '') === col.id);
        if (!td) continue;
        const text = (td.textContent || '').trim();
        const noData = /No data/i.test(text) || text === '-';
        const time = noData ? null : parseTime(td);
        const topics = noData ? { learned: null, attempted: null } : parseTopics(td);
        out.push({
          classCode: cls.code,
          className: cls.name,
          student,
          granularity: gran,
          periodStart: iso(col.start),
          periodEnd: iso(col.end),
          periodLabel: col.spec,
          dayOfWeek: col.dowLabel,
          year: col.start.y,
          month: col.start.m,
          monthName: MONTH_NAMES[col.start.m - 1],
          time,
          minutes: timeToMinutes(time),
          learned: topics.learned,
          attempted: topics.attempted,
          totalTimeInAleks: totalAleks,
          scrapedAt: new Date().toISOString(),
        });
      }
    }
    return out;
  }

  /** A fingerprint of the current header, used to detect a refresh. */
  function tableSignature() {
    return rawColumns().map((c) => c.spec).join('|');
  }

  /** Wait for the table to re-render into something matching the request. */
  async function waitForTable(batch, gran, want, prevSig) {
    const ok = await waitFor(() => {
      const cols = datedColumns(want.start.y);
      if (!cols.length) return false;
      if (gran === 'month') return cols[0].start.m === batch[0].m ? cols : false;
      const first = cols[0].start;
      const last = cols[cols.length - 1].end;
      return (dayGap(first, want.start) <= 7 && dayGap(last, want.end) <= 7) ? cols : false;
    }, 40000, 350);
    if (!ok) {
      throw new Error('The table did not refresh with the requested period ' +
        `(header still reads "${tableSignature() || 'empty'}").`);
    }
    if (prevSig && tableSignature() === prevSig) {
      // Same header as before: either a genuine re-request of the same range, or
      // the apply silently failed. The validation above already passed, so this
      // is only worth a note.
      log('Header unchanged after apply — assuming the same range was re-requested.', 'warn');
    }
    await jitter(400, 1100);
    return ok;
  }

  // ===========================================================================
  // Accumulated data
  // ===========================================================================
  const rowKey = (r) => `${r.classCode}|${r.student}|${r.granularity}|${r.periodStart}`;

  function allRows() {
    let rows = store.get(KEY_DATA, null);
    if (rows) return rows;
    // Migrate v2 (month-only, no period bounds).
    const old = store.get(KEY_DATA_V2, null);
    if (!old || !old.length) return [];
    rows = old.map((r) => Object.assign({}, r, {
      granularity: 'month',
      periodStart: iso({ y: r.year, m: r.month, d: 1 }),
      periodEnd: iso({ y: r.year, m: r.month, d: daysInMonth(r.year, r.month) }),
      periodLabel: r.monthLabel || '',
      dayOfWeek: '',
    }));
    store.set(KEY_DATA, rows);
    log(`Migrated ${rows.length} row(s) from the previous storage format.`);
    return rows;
  }

  /** Re-scraping a period replaces that cell rather than duplicating it. */
  function mergeRows(newRows) {
    const rows = allRows();
    const idx = new Map();
    rows.forEach((r, i) => idx.set(rowKey(r), i));
    for (const r of newRows) {
      const k = rowKey(r);
      if (idx.has(k)) rows[idx.get(k)] = r;
      else { idx.set(k, rows.length); rows.push(r); }
    }
    store.set(KEY_DATA, rows);
    return rows.length;
  }

  // ===========================================================================
  // Month planning
  // ===========================================================================
  function candidateMonths(p) {
    p = p || prefs();
    const out = [];
    for (let a = absMonth(p.startYear, p.startMonth); a <= absMonth(p.endYear, p.endMonth); a++) {
      const { y, m } = fromAbs(a);
      if (p.skipJuly && m === 7) continue;
      out.push({ y, m, key: monthKey(y, m) });
    }
    return out;
  }

  function selectedMonths() {
    const p = prefs();
    const cands = candidateMonths(p);
    if (!p.selected) return cands;
    const set = new Set(p.selected);
    return cands.filter((c) => set.has(c.key));
  }

  /**
   * Group selected months into queries.
   * Only calendar-consecutive months can share one, since the report renders
   * columns inside a single contiguous range. The cap is 4: the four longest
   * consecutive months (123 days, ~17.6 weeks) still fit the 20-week maximum.
   */
  function planBatches() {
    const size = Math.max(1, Math.min(4, Number(prefs().batchMonths) || 1));
    const batches = [];
    let cur = [];
    for (const mo of selectedMonths()) {
      if (!cur.length) { cur = [mo]; continue; }
      const prev = cur[cur.length - 1];
      const consecutive = absMonth(mo.y, mo.m) === absMonth(prev.y, prev.m) + 1;
      if (consecutive && cur.length < size) cur.push(mo);
      else { batches.push(cur); cur = [mo]; }
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  function batchRange(batch) {
    const a = batch[0];
    const b = batch[batch.length - 1];
    return {
      start: { y: a.y, m: a.m, d: 1 },
      end: { y: b.y, m: b.m, d: daysInMonth(b.y, b.m) },
    };
  }

  function activeGrans() {
    const g = prefs().granularities || [];
    const out = GRANS.filter((x) => g.indexOf(x) >= 0);
    return out.length ? out : ['month'];
  }

  /** One job per (granularity, batch), in the order they will run. */
  function planJobs() {
    const jobs = [];
    for (const gran of activeGrans()) {
      for (const batch of planBatches()) jobs.push({ gran, batch });
    }
    return jobs;
  }

  // ===========================================================================
  // Run state machine
  // ---------------------------------------------------------------------------
  // Nothing lives in a closure: each step writes its position to storage, so a
  // reload re-enters at bootstrap() and resumes instead of starting over.
  // ===========================================================================
  const getState = () => store.get(KEY_STATE, { active: false });
  function setState(patch) {
    const next = Object.assign(getState(), patch);
    store.set(KEY_STATE, next);
    renderStatus();
    return next;
  }

  let running = false;

  async function runLoop() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const st = getState();
        if (!st.active) { log('Stopped.', 'warn'); break; }

        const jobs = st.jobs || [];
        if (st.jobIndex >= jobs.length) {
          setState({ active: false, done: true });
          log(`Finished ${st.classLabel || ''} — ${jobs.length} quer` +
              `${jobs.length === 1 ? 'y' : 'ies'}. Switch class and run again, ` +
              'or export the CSV.', 'ok');
          break;
        }

        const { gran, batch } = jobs[st.jobIndex];
        const want = batchRange(batch);
        log(`Query ${st.jobIndex + 1}/${jobs.length} · ${gran} · ` +
            batch.map((b) => `${pad2(b.m)}/${b.y}`).join(', '));

        await ensurePeriod(gran);
        const prevSig = tableSignature();
        await openFilterDialog();
        await setDateRange(want.start, want.end);
        await applyDialog();
        await waitForTable(batch, gran, want, prevSig);

        const cls = { code: st.classCode || classId(), name: st.className || detectClassName() };
        const rows = scrapeTable(cls, batch, gran, want);
        const total = mergeRows(rows);
        const results = $(SEL.results);
        log(`Captured ${rows.length} cell(s)` +
            (results ? ` (${(results.textContent || '').trim()})` : '') +
            `. Stored rows: ${total}.`, 'ok');

        setState({ jobIndex: st.jobIndex + 1 });
        await jitter(1500, 4000);
      }
    } catch (err) {
      const msg = (err && err.message) ? err.message : String(err);
      log('Stopped: ' + msg, 'err');
      setState({ active: false, error: msg });
    } finally {
      running = false;
      renderStatus();
    }
  }

  function startRun() {
    const jobs = planJobs();
    if (!jobs.length) { log('Nothing selected to scrape.', 'warn'); return; }
    const code = detectClassCode();
    const name = detectClassName();
    if (!code) {
      log('Class code not found — set it in the panel so rows are not merged ' +
          'with another section of the same name.', 'warn');
    }
    const shown = displayName(code, name);
    setState({
      active: true, done: false, error: null,
      jobs, jobIndex: 0,
      classCode: code || name || '(unknown class)',
      className: name || '',
      classLabel: [shown, code].filter(Boolean).join(' · '),
    });
    log(`Starting ${shown || '(class)'}${code ? ' (' + code + ')' : ''}: ` +
        `${jobs.length} quer${jobs.length === 1 ? 'y' : 'ies'} across ` +
        `${activeGrans().join(', ')}.`);
    runLoop();
  }

  function stopRun() {
    setState({ active: false });
    log('Stop requested — halting after the current step.', 'warn');
  }

  /** Runs on every page load; resumes an interrupted run. */
  async function bootstrap() {
    const st = getState();
    if (!st.active) return;
    if (!st.jobs) setState({ jobs: planJobs(), jobIndex: 0 });
    log('Resuming the run after a page load…');
    await jitter(2000, 4500); // let the SPA settle before touching anything
    runLoop();
  }

  // ===========================================================================
  // CSV export
  // ===========================================================================
  function csvEscape(v) {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  const byPeriod = (a, b) =>
    (a.classCode || '').localeCompare(b.classCode || '') ||
    (a.student || '').localeCompare(b.student || '') ||
    GRANS.indexOf(a.granularity) - GRANS.indexOf(b.granularity) ||
    (a.periodStart || '').localeCompare(b.periodStart || '');

  /**
   * Exports are built as a matrix ([header, ...rows]) and only then serialised.
   * That keeps CSV quoting in one place and lets the preview render real table
   * cells — important here, because every student name contains a comma
   * ("Delacroix Mbeki, Amara"), so round-tripping through CSV text would mean
   * escaping and unescaping the same values in opposite directions.
   */
  const matrixToCsv = (m) => m.map((row) => row.map(csvEscape).join(',')).join('\r\n');

  function longMatrix(rows) {
    const head = ['ClassCode', 'ClassName', 'Student', 'Granularity', 'PeriodStart',
      'PeriodEnd', 'PeriodLabel', 'DayOfWeek', 'Year', 'Month', 'MonthName', 'Time',
      'Minutes', 'TopicsLearned', 'TopicsAttempted', 'TotalTimeInALEKS', 'ScrapedAt'];
    const out = [head];
    for (const r of rows.slice().sort(byPeriod)) {
      out.push([r.classCode, displayName(r.classCode, r.className), r.student,
        r.granularity, r.periodStart,
        r.periodEnd, r.periodLabel, r.dayOfWeek, r.year, pad2(r.month), r.monthName,
        r.time, r.minutes, r.learned, r.attempted, r.totalTimeInAleks, r.scrapedAt]);
    }
    return out;
  }

  /** Students down, periods across, for one granularity and one metric. */
  function pivotMatrix(rows, gran, metric) {
    const subset = rows.filter((r) => r.granularity === gran);
    if (!subset.length) return null;
    const keys = [];
    const seen = new Set();
    subset.slice().sort((a, b) => (a.periodStart || '').localeCompare(b.periodStart || ''))
      .forEach((r) => {
        if (!seen.has(r.periodStart)) { seen.add(r.periodStart); keys.push(r.periodStart); }
      });
    const pick = (r) => (metric === 'minutes' ? r.minutes
      : metric === 'attempted' ? r.attempted : r.learned);

    const byStudent = new Map();
    for (const r of subset) {
      const sk = `${r.classCode}|${r.student}`;
      if (!byStudent.has(sk)) {
        byStudent.set(sk, { code: r.classCode, name: r.className, student: r.student, cells: {} });
      }
      byStudent.get(sk).cells[r.periodStart] = pick(r);
    }
    const out = [['ClassCode', 'ClassName', 'Student'].concat(keys).concat(['Total'])];
    const sorted = Array.from(byStudent.values()).sort((a, b) =>
      (a.code || '').localeCompare(b.code || '') || a.student.localeCompare(b.student));
    for (const s of sorted) {
      let total = 0;
      const cells = keys.map((k) => {
        const v = s.cells[k];
        if (typeof v === 'number') total += v;
        return v == null ? '' : v;
      });
      out.push([s.code, displayName(s.code, s.name), s.student].concat(cells)
        .concat([Math.round(total * 100) / 100]));
    }
    return out;
  }

  // ===========================================================================
  // Quota ledger
  // ---------------------------------------------------------------------------
  // Students owe a fixed number of topics per month (32 by default). A shortfall
  // carries forward, and the next month's topics pay off that debt BEFORE they
  // count toward the current month. So 24 in November then 32 in December gives:
  // December = 8 makeup + 24 applied, gradebook credit 24, balance still -8.
  // Surplus only appears once completed - makeup exceeds the quota.
  // ===========================================================================
  function applyQuota(opening, completed, required, carrySurplus) {
    const deficit = Math.max(0, -opening);
    const makeup = Math.min(completed, deficit);
    const applied = Math.min(Math.max(0, completed - makeup), required);
    const surplus = Math.max(0, completed - makeup - required);
    const raw = opening + completed - required;
    return {
      opening,
      makeup,
      applied,
      surplus,
      shortfall: Math.max(0, required - applied),
      // Surpluses do not bank by default: the closing balance is clamped at 0, so
      // only debt rolls forward and a strong month cannot excuse a later weak one.
      // The surplus itself is still reported, just not carried.
      closing: carrySurplus === true ? raw : Math.min(0, raw),
    };
  }

  const studentKey = (r) => `${r.classCode}|${r.student}`;
  const num = (v) => (typeof v === 'number' ? v : 0);
  const round2 = (v) => Math.round(v * 100) / 100;

  /** Oldest and newest scrapedAt across a set of rows, for freshness reporting. */
  function freshness(rows) {
    let lo = null; let hi = null;
    for (const r of rows) {
      const t = r.scrapedAt;
      if (!t) continue;
      if (lo == null || t < lo) lo = t;
      if (hi == null || t > hi) hi = t;
    }
    return { oldest: lo, newest: hi };
  }

  const shortStamp = (iso8601) => (iso8601 ? iso8601.replace('T', ' ').slice(0, 16) : '');

  /**
   * Per-student, per-month ledger.
   *
   * Monthly totals come from month rows where they exist, otherwise from summing
   * day rows for that calendar month (both are exact). Week rows are never used,
   * because ALEKS aligns weeks to Sunday and they straddle month boundaries.
   *
   * Months that were never scraped are absent entirely, and the balance carries
   * across the gap -- a month that WAS scraped and showed no activity counts as
   * a real zero and costs the full quota.
   */
  function ledgerRecords(rows, quota, carrySurplus) {
    const people = new Map();
    for (const r of rows) {
      if (r.granularity !== 'month' && r.granularity !== 'day') continue;
      const k = studentKey(r);
      if (!people.has(k)) {
        people.set(k, { classCode: r.classCode, className: r.className,
          student: r.student, months: new Map(), days: new Map() });
      }
      const p = people.get(k);
      const mk = monthKey(r.year, r.month);
      if (r.granularity === 'month') p.months.set(mk, r);
      else {
        if (!p.days.has(mk)) p.days.set(mk, []);
        p.days.get(mk).push(r);
      }
    }

    const out = [];
    const sorted = Array.from(people.values()).sort((a, b) =>
      (a.classCode || '').localeCompare(b.classCode || '') ||
      a.student.localeCompare(b.student));

    for (const p of sorted) {
      const keys = Array.from(new Set(
        Array.from(p.months.keys()).concat(Array.from(p.days.keys())))).sort();
      let balance = 0;
      for (const mk of keys) {
        const y = Number(mk.slice(0, 4));
        const m = Number(mk.slice(5, 7));
        let completed; let attempted; let minutes; let source; let src;
        const mr = p.months.get(mk);
        if (mr) {
          completed = num(mr.learned);
          attempted = num(mr.attempted);
          minutes = num(mr.minutes);
          source = 'month';
          src = [mr];
        } else {
          const ds = p.days.get(mk) || [];
          completed = ds.reduce((a, r) => a + num(r.learned), 0);
          attempted = ds.reduce((a, r) => a + num(r.attempted), 0);
          minutes = ds.reduce((a, r) => a + num(r.minutes), 0);
          source = `day (${ds.length} day${ds.length === 1 ? '' : 's'})`;
          src = ds;
        }
        const q = applyQuota(balance, completed, quota, carrySurplus);
        balance = q.closing;
        const f = freshness(src);
        out.push({ classCode: p.classCode, className: p.className, student: p.student,
          monthKey: mk, y, m, source, quota, completed, attempted,
          minutes: round2(minutes), q, oldest: f.oldest, newest: f.newest });
      }
    }
    return out;
  }

  /** `classCode|student|YYYY-MM` -> ledger record, for joining onto period rows. */
  function ledgerIndex(records) {
    const idx = new Map();
    for (const r of records) idx.set(`${r.classCode}|${r.student}|${r.monthKey}`, r);
    return idx;
  }

  // ===========================================================================
  // Marking periods
  // ---------------------------------------------------------------------------
  // One per line, as:   Name, start, end[, target]
  //               or:   Name, end[, target]     (start = day after the previous)
  // Dates accept YYYY-MM-DD or M/D/YYYY.
  // ===========================================================================
  function parseDateish(s) {
    s = (s || '').trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return iso({ y: +m[1], m: +m[2], d: +m[3] });
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (m) return iso({ y: +m[3], m: +m[1], d: +m[2] });
    return null;
  }

  const nextDay = (isoStr) => {
    const [y, m, d] = isoStr.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + 1));
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  };

  const spanDays = (a, b) => Math.round((utc({
    y: +b.slice(0, 4), m: +b.slice(5, 7), d: +b.slice(8, 10),
  }) - utc({
    y: +a.slice(0, 4), m: +a.slice(5, 7), d: +a.slice(8, 10),
  })) / 86400000) + 1;

  function parseMarkingPeriods(text) {
    const periods = [];
    const errors = [];
    (text || '').split(/\r?\n/).forEach((line, i) => {
      const raw = line.trim();
      if (!raw || raw.startsWith('#')) return;
      const f = raw.split(',').map((x) => x.trim());
      if (f.length < 2) { errors.push(`Line ${i + 1}: need at least "Name, end date".`); return; }
      const name = f[0];
      const a = parseDateish(f[1]);
      const b = f.length > 2 ? parseDateish(f[2]) : null;
      let start; let end; let targetField;
      if (a && b) { start = a; end = b; targetField = f[3]; }
      else if (a) {
        end = a;
        targetField = f[2];
        const prev = periods[periods.length - 1];
        start = prev ? nextDay(prev.end) : null;
        if (!start) {
          errors.push(`Line ${i + 1}: "${name}" has no start date and no earlier period ` +
            'to follow — give it as "Name, start, end".');
          return;
        }
      } else { errors.push(`Line ${i + 1}: could not read a date in "${raw}".`); return; }
      if (end < start) { errors.push(`Line ${i + 1}: "${name}" ends before it starts.`); return; }
      const t = targetField != null && targetField !== '' ? Number(targetField) : null;
      periods.push({ name, start, end,
        target: Number.isFinite(t) ? t : null });
    });
    return { periods, errors };
  }

  /** Default target when none is given: the monthly quota, pro-rated by length. */
  const defaultTarget = (p, quota) =>
    Math.round(quota * (spanDays(p.start, p.end) / 30.44));

  /**
   * Per-student, per-marking-period totals.
   *
   * Day rows attribute exactly. Without them, week and month rows are used only
   * when they fall ENTIRELY inside the period -- a week spanning the boundary is
   * excluded rather than split, and Coverage reports how much of the period the
   * attributed rows actually account for, so partial data is visible.
   */
  function markingPeriodRecords(rows, periods, quota, carrySurplus) {
    const out = [];
    if (!periods.length) return out;
    const ordered = periods.slice().sort((a, b) => a.start.localeCompare(b.start));
    const people = new Map();
    for (const r of rows) {
      const k = studentKey(r);
      if (!people.has(k)) {
        people.set(k, { classCode: r.classCode, className: r.className,
          student: r.student, rows: [] });
      }
      people.get(k).rows.push(r);
    }

    const sorted = Array.from(people.values()).sort((a, b) =>
      (a.classCode || '').localeCompare(b.classCode || '') ||
      a.student.localeCompare(b.student));

    for (const p of sorted) {
      let balance = 0;
      for (const mp of ordered) {
        const inside = (r) => r.periodStart >= mp.start && r.periodEnd <= mp.end;
        let picked = p.rows.filter((r) => r.granularity === 'day' && inside(r));
        let source = 'day';
        if (!picked.length) {
          picked = p.rows.filter((r) => r.granularity === 'month' && inside(r));
          source = 'month';
        }
        if (!picked.length) {
          picked = p.rows.filter((r) => r.granularity === 'week' && inside(r));
          source = 'week';
        }
        if (!picked.length) continue;

        const days = spanDays(mp.start, mp.end);
        const covered = picked.reduce((a, r) => a + spanDays(r.periodStart, r.periodEnd), 0);
        const completed = picked.reduce((a, r) => a + num(r.learned), 0);
        const attempted = picked.reduce((a, r) => a + num(r.attempted), 0);
        const minutes = picked.reduce((a, r) => a + num(r.minutes), 0);
        const target = mp.target == null ? defaultTarget(mp, quota) : mp.target;
        const q = applyQuota(balance, completed, target, carrySurplus);
        balance = q.closing;
        out.push({ classCode: p.classCode, className: p.className, student: p.student,
          mp, source: source + (mp.target == null ? ' \u00b7 target derived' : ''),
          days, covered, coverage: Math.round((covered / days) * 100) + '%',
          target, completed, attempted, minutes: round2(minutes), q });
      }
    }
    return out;
  }

  /** `classCode|student|MarkingPeriod` -> record, for joining onto period rows. */
  function markingPeriodIndex(records) {
    const idx = new Map();
    for (const r of records) idx.set(`${r.classCode}|${r.student}|${r.mp.name}`, r);
    return idx;
  }

  // ===========================================================================
  // The single combined export
  // ---------------------------------------------------------------------------
  // One row per student per period, with the monthly ledger and marking-period
  // figures joined on. The ledger and MP values repeat across every row of the
  // month or period they describe -- that is deliberate denormalisation, so one
  // file answers every question without cross-referencing a second.
  // ===========================================================================
  const BLANK_LEDGER = new Array(10).fill('');
  const BLANK_MP = new Array(15).fill('');

  function combinedMatrix(rows) {
    const p = prefs();
    const quota = Number(p.monthlyQuota) || 0;
    const carry = p.carrySurplus;
    const { periods, errors } = parseMarkingPeriods(p.markingPeriods);
    errors.forEach((e) => log(e, 'warn'));

    const ledIdx = ledgerIndex(ledgerRecords(rows, quota, carry));
    const mpRecs = markingPeriodRecords(rows, periods, quota, carry);
    const mpIdx = markingPeriodIndex(mpRecs);
    const ordered = periods.slice().sort((a, b) => a.start.localeCompare(b.start));
    const exportedAt = new Date().toISOString();

    const head = [
      // the scraped cell
      'ClassCode', 'ClassName', 'Student', 'Granularity', 'PeriodStart', 'PeriodEnd',
      'PeriodLabel', 'DayOfWeek', 'Year', 'Month', 'MonthName', 'Time', 'Minutes',
      'TopicsLearned', 'TopicsAttempted', 'TotalTimeInALEKS', 'ScrapedAt',
      // the monthly ledger for that calendar month
      'Quota', 'MonthSource', 'MonthCompleted', 'MonthOpeningBalance',
      'MonthMakeupApplied', 'MonthAppliedToMonth', 'MonthShortfall', 'MonthSurplus',
      'MonthClosingBalance', 'MonthPercentOfQuota',
      // the marking period containing that cell
      'MarkingPeriod', 'MPStart', 'MPEnd', 'MPSource', 'MPCoveragePercent', 'MPTarget',
      'MPCompleted', 'MPAttempted', 'MPMinutes', 'MPOpeningBalance', 'MPMakeupApplied',
      'MPAppliedToPeriod', 'MPShortfall', 'MPSurplus', 'MPClosingBalance',
      'ExportedAt',
    ];
    const out = [head];

    for (const r of rows.slice().sort(byPeriod)) {
      const led = ledIdx.get(`${r.classCode}|${r.student}|${monthKey(r.year, r.month)}`);
      const ledCols = led ? [led.quota, led.source, led.completed, led.q.opening,
        led.q.makeup, led.q.applied, led.q.shortfall, led.q.surplus, led.q.closing,
        led.quota ? Math.round((led.q.applied / led.quota) * 100) + '%' : '']
        : BLANK_LEDGER;

      // Containment, the same rule the MP totals use: a period straddling a
      // boundary belongs to neither, rather than being split between them.
      const mp = ordered.find((x) => r.periodStart >= x.start && r.periodEnd <= x.end);
      const rec = mp ? mpIdx.get(`${r.classCode}|${r.student}|${mp.name}`) : null;
      const mpCols = rec ? [rec.mp.name, rec.mp.start, rec.mp.end, rec.source,
        rec.coverage, rec.target, rec.completed, rec.attempted, rec.minutes,
        rec.q.opening, rec.q.makeup, rec.q.applied, rec.q.shortfall, rec.q.surplus,
        rec.q.closing] : BLANK_MP;

      out.push([r.classCode, displayName(r.classCode, r.className), r.student,
        r.granularity, r.periodStart,
        r.periodEnd, r.periodLabel, r.dayOfWeek, r.year, pad2(r.month), r.monthName,
        r.time, r.minutes, r.learned, r.attempted, r.totalTimeInAleks, r.scrapedAt]
        .concat(ledCols).concat(mpCols).concat([exportedAt]));
    }
    return out;
  }

  function rowsForScope(thisClassOnly) {
    const rows = allRows();
    if (!thisClassOnly) return rows;
    const code = classId();
    return rows.filter((r) => r.classCode === code);
  }

  /**
   * Hand the CSV over. A blob download is the happy path, but Safari on iOS
   * treats a[download] inconsistently, so we always also copy to the clipboard
   * and print into a selectable box.
   */
  /**
   * Render a matrix as a scrollable table inside the panel, so the data can be
   * checked before any file is written. Long tables are capped on screen; the
   * cap never affects what an export writes.
   */
  const PREVIEW_CAP = 400;

  function showPreview(matrix, title, srcRows) {
    const host = document.getElementById('aleks-tnt-preview');
    if (!host) return;
    host.textContent = '';
    if (!matrix || matrix.length < 2) {
      host.appendChild(el('div', { class: 'tnt-note', text: `${title}: nothing stored yet.` }));
      return;
    }
    const head = matrix[0];
    const bodyRows = matrix.slice(1);
    const f = freshness(srcRows || []);
    const fresh = f.newest
      ? ` · scraped ${shortStamp(f.oldest)}${f.oldest === f.newest ? '' : ' → ' + shortStamp(f.newest)}`
      : '';

    const bar = el('div', { class: 'tnt-preview-bar' }, [
      el('span', { class: 'tnt-note',
        text: `${title} — ${bodyRows.length} row(s) × ${head.length} column(s)` +
          (bodyRows.length > PREVIEW_CAP ? `, showing the first ${PREVIEW_CAP}` : '') + fresh }),
      el('button', { class: 'tnt-btn sec', text: 'Close',
        onclick: () => { host.textContent = ''; } }),
    ]);
    host.appendChild(bar);

    const wrap = el('div', { class: 'tnt-preview-wrap' });
    const table = el('table', { class: 'tnt-preview-table' });
    const thead = el('thead');
    thead.appendChild(el('tr', {}, head.map((h) => el('th', { text: String(h == null ? '' : h) }))));
    table.appendChild(thead);
    const tbody = el('tbody');
    for (const row of bodyRows.slice(0, PREVIEW_CAP)) {
      tbody.appendChild(el('tr', {}, row.map((c) =>
        el('td', { text: c == null || c === '' ? '—' : String(c) }))));
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    host.appendChild(wrap);
    host.scrollIntoView({ block: 'nearest' });
    log(`Previewing ${title}: ${bodyRows.length} row(s).`);
  }

  function deliverCsv(text, filename) {
    if (!text || text.indexOf('\r\n') === -1) { log('Nothing to export yet.', 'warn'); return; }
    let downloaded = false;
    try {
      const blob = new Blob(['\ufeff' + text], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
      downloaded = true;
    } catch (e) {
      log('Download blocked — use the copy button or the text box.', 'warn');
    }
    try { if (typeof GM_setClipboard === 'function') GM_setClipboard(text, 'text'); } catch (e) { /* ignore */ }
    showCsvBox(text, filename, downloaded);
    log(`${filename}: ${text.split('\r\n').length - 1} row(s).`, 'ok');
  }

  function showCsvBox(text, filename, downloaded) {
    let box = document.getElementById('aleks-tnt-csvbox');
    if (!box) {
      box = document.createElement('div');
      box.id = 'aleks-tnt-csvbox';
      (document.getElementById('aleks-tnt-export') || document.body).appendChild(box);
    }
    box.textContent = '';
    box.appendChild(el('div', { class: 'tnt-note', text: downloaded
      ? `${filename} downloaded and copied to the clipboard. Full text below:`
      : `${filename} — select all and copy from below:` }));
    const ta = el('textarea', { rows: '8', readonly: 'readonly' });
    ta.value = text;
    box.appendChild(ta);
    box.appendChild(el('button', { class: 'tnt-btn sec', text: 'Select all',
      onclick: () => { ta.focus(); ta.select(); } }));
  }

  // ===========================================================================
  // UI
  // ---------------------------------------------------------------------------
  // Colours come from CSS variables keyed off data-theme, so Auto / Light / Dark
  // is a real choice. Auto defers to prefers-color-scheme.
  // ===========================================================================
  const CSS = `
#aleks-tnt-panel{
 --bg:#ffffff; --fg:#1f2626; --muted:#44514f; --line:#c7d0d0; --line-soft:#dde3e3;
 --accent:#0b6e6e; --accent-fg:#ffffff; --sunken:#f6f8f8; --status:#f1f6f6;
 --ok:#0a6b3d; --warn:#8a5a00; --err:#a11111; --shadow:rgba(0,0,0,.18);
 position:fixed;right:12px;bottom:12px;width:378px;max-height:84vh;display:flex;
 flex-direction:column;z-index:2147483000;background:var(--bg);color:var(--fg);
 border:1px solid var(--line);border-radius:10px;box-shadow:0 6px 24px var(--shadow);
 font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
#aleks-tnt-panel[data-theme="dark"]{
 --bg:#182020; --fg:#e6eceb; --muted:#9fb0ae; --line:#2e3a3a; --line-soft:#2e3a3a;
 --accent:#0e8c8c; --accent-fg:#ffffff; --sunken:#101616; --status:#101616;
 --ok:#4cc38a; --warn:#e0a33a; --err:#ff8a8a; --shadow:rgba(0,0,0,.5)}
@media (prefers-color-scheme:dark){
 #aleks-tnt-panel[data-theme="auto"]{
  --bg:#182020; --fg:#e6eceb; --muted:#9fb0ae; --line:#2e3a3a; --line-soft:#2e3a3a;
  --accent:#0e8c8c; --accent-fg:#ffffff; --sunken:#101616; --status:#101616;
  --ok:#4cc38a; --warn:#e0a33a; --err:#ff8a8a; --shadow:rgba(0,0,0,.5)}}
#aleks-tnt-panel.tnt-collapsed{width:auto;max-height:none}
#aleks-tnt-panel.tnt-collapsed .tnt-body{display:none}
#aleks-tnt-panel.tnt-dragging{opacity:.92;user-select:none}
#aleks-tnt-panel .tnt-head{display:flex;align-items:center;gap:6px;padding:9px 10px;
 background:var(--accent);color:var(--accent-fg);border-radius:9px 9px 0 0;cursor:grab;
 touch-action:none;flex:0 0 auto}
#aleks-tnt-panel.tnt-collapsed .tnt-head{border-radius:9px}
#aleks-tnt-panel.tnt-dragging .tnt-head{cursor:grabbing}
#aleks-tnt-panel .tnt-head b{flex:1;font-weight:600;font-size:13px}
#aleks-tnt-panel .tnt-head .tnt-grip{opacity:.75;font-size:14px;letter-spacing:1px}
#aleks-tnt-panel .tnt-head button{background:transparent;border:0;color:var(--accent-fg);
 cursor:pointer;font-size:14px;padding:0 4px;line-height:1}
#aleks-tnt-panel .tnt-body{padding:10px;overflow:auto;flex:1 1 auto}
#aleks-tnt-panel fieldset{border:1px solid var(--line-soft);border-radius:8px;
 margin:0 0 10px;padding:8px}
#aleks-tnt-panel legend{font-weight:600;font-size:12px;padding:0 4px;color:var(--muted)}
#aleks-tnt-panel legend.tnt-legend-toggle{cursor:pointer;user-select:none;
 display:flex;align-items:center;gap:5px;border-radius:4px}
#aleks-tnt-panel legend.tnt-legend-toggle:hover{color:var(--accent)}
#aleks-tnt-panel legend.tnt-legend-toggle:focus-visible{outline:2px solid var(--accent);
 outline-offset:1px}
#aleks-tnt-panel .tnt-sec-caret{font-size:10px;line-height:1}
#aleks-tnt-panel fieldset.tnt-closed{padding-top:2px;padding-bottom:2px}
#aleks-tnt-panel fieldset.tnt-closed>*:not(legend){display:none}
#aleks-tnt-panel label{display:block;margin:4px 0;font-size:12px}
#aleks-tnt-panel select,#aleks-tnt-panel input[type=text],#aleks-tnt-panel textarea{
 width:100%;padding:4px 6px;border:1px solid var(--line);border-radius:6px;font-size:12px;
 background:var(--bg);color:var(--fg);box-sizing:border-box}
#aleks-tnt-panel .tnt-row{display:flex;gap:6px}
#aleks-tnt-panel .tnt-row>*{flex:1;min-width:0}
#aleks-tnt-panel .tnt-btn{display:inline-block;margin:3px 3px 0 0;padding:6px 10px;
 border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);
 border-radius:6px;cursor:pointer;font-size:12px}
#aleks-tnt-panel .tnt-btn.sec{background:var(--bg);color:var(--accent)}
#aleks-tnt-panel .tnt-btn.warn{background:var(--bg);color:var(--err);border-color:var(--err)}
#aleks-tnt-panel .tnt-btn:disabled{opacity:.45;cursor:default}
#aleks-tnt-panel .tnt-months{display:grid;grid-template-columns:1fr 1fr;gap:2px 8px;
 max-height:170px;overflow:auto;margin:4px 0}
#aleks-tnt-panel .tnt-months label{margin:1px 0;white-space:nowrap}
#aleks-tnt-panel #aleks-tnt-log{height:120px;overflow:auto;background:var(--sunken);
 border:1px solid var(--line-soft);border-radius:6px;padding:6px;
 font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
#aleks-tnt-panel .tnt-log-line{white-space:pre-wrap;word-break:break-word}
#aleks-tnt-panel .tnt-ok{color:var(--ok)}
#aleks-tnt-panel .tnt-warn{color:var(--warn)}
#aleks-tnt-panel .tnt-err{color:var(--err)}
#aleks-tnt-panel .tnt-status{font-size:12px;margin:0 0 8px;padding:6px;border-radius:6px;
 background:var(--status)}
#aleks-tnt-panel .tnt-note{font-size:11px;color:var(--muted);margin:4px 0}
#aleks-tnt-panel .tnt-chk{display:flex;align-items:center;gap:6px}
#aleks-tnt-panel .tnt-chk input{width:auto}
#aleks-tnt-panel #aleks-tnt-csvbox textarea{font:11px ui-monospace,Menlo,monospace}
#aleks-tnt-panel .tnt-export-row{display:flex;align-items:center;gap:6px;margin-top:4px}
#aleks-tnt-panel .tnt-export-label{flex:1;font-size:12px;min-width:0}
#aleks-tnt-panel .tnt-export-row .tnt-btn{margin:0}
#aleks-tnt-panel .tnt-preview-bar{display:flex;align-items:center;gap:6px;margin-top:8px}
#aleks-tnt-panel .tnt-preview-bar .tnt-note{flex:1;margin:0}
#aleks-tnt-panel .tnt-preview-bar .tnt-btn{margin:0}
#aleks-tnt-panel .tnt-preview-wrap{max-height:230px;overflow:auto;border:1px solid var(--line);
 border-radius:6px;background:var(--sunken);margin-top:4px}
#aleks-tnt-panel .tnt-preview-table{border-collapse:collapse;font:11px/1.35 ui-monospace,
 SFMono-Regular,Menlo,monospace;white-space:nowrap}
#aleks-tnt-panel .tnt-preview-table th,#aleks-tnt-panel .tnt-preview-table td{
 border-bottom:1px solid var(--line-soft);border-right:1px solid var(--line-soft);
 padding:3px 6px;text-align:left}
#aleks-tnt-panel .tnt-preview-table thead th{position:sticky;top:0;background:var(--accent);
 color:var(--accent-fg);z-index:1;font-weight:600}
#aleks-tnt-panel .tnt-preview-table tbody tr:nth-child(even){background:var(--status)}
@media (max-width:480px){#aleks-tnt-panel{width:min(94vw,378px)}}
`;

  function el(tag, attrs, kids) {
    const n = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n[k] = v;
      else n.setAttribute(k, v);
    });
    (kids || []).forEach((k) => n.appendChild(k));
    return n;
  }

  function select(options, value, onchange) {
    const s = el('select', {});
    options.forEach(([v, t]) => s.appendChild(el('option', { value: String(v), text: t })));
    s.value = String(value);
    s.onchange = onchange;
    return s;
  }

  /**
   * A collapsible fieldset. The legend is the toggle, and the open/closed state
   * is remembered per section. `defaultOpen` applies only until the user has
   * touched that section, so the stored value always wins afterwards.
   */
  function section(key, title, defaultOpen, attrs) {
    const stored = (prefs().sections || {})[key];
    const open = stored === undefined ? !!defaultOpen : stored === true;
    const fs = el('fieldset', Object.assign({ class: open ? '' : 'tnt-closed' }, attrs || {}));
    const caret = el('span', { class: 'tnt-sec-caret', text: open ? '\u25be' : '\u25b8' });
    const lg = el('legend', { class: 'tnt-legend-toggle', role: 'button',
      tabindex: '0', 'aria-expanded': String(open) }, [
      caret, el('span', { text: title }),
    ]);
    const toggle = () => {
      const closed = fs.classList.toggle('tnt-closed');
      caret.textContent = closed ? '\u25b8' : '\u25be';
      lg.setAttribute('aria-expanded', String(!closed));
      const secs = Object.assign({}, prefs().sections || {});
      secs[key] = !closed;
      setPrefs({ sections: secs });
    };
    lg.onclick = toggle;
    lg.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    };
    fs.appendChild(lg);
    return fs;
  }

  const monthOpts = () => MONTH_NAMES.map((n, i) => [i + 1, n]);
  function yearOpts() {
    const now = new Date().getFullYear();
    const out = [];
    for (let y = now - 6; y <= now + 2; y++) out.push([y, String(y)]);
    return out;
  }

  const THEME_ICON = { auto: '◐', light: '☀', dark: '☾' };

  function applyTheme(panel) {
    panel.setAttribute('data-theme', prefs().theme || 'auto');
  }

  /**
   * Make the panel draggable by its header, remembering where it was put.
   * The header is also the collapse toggle, so we measure travel and swallow
   * the click that ends a real drag — otherwise every move would collapse it.
   */
  function makeDraggable(panel, handle) {
    let startX = 0; let startY = 0; let originLeft = 0; let originTop = 0;
    let dragging = false; let moved = 0;

    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      moved = Math.max(moved, Math.abs(dx) + Math.abs(dy));
      applyPos(panel, originLeft + dx, originTop + dy);
      e.preventDefault();
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      panel.classList.remove('tnt-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const r = panel.getBoundingClientRect();
      setPrefs({ pos: { left: Math.round(r.left), top: Math.round(r.top) } });
    };

    handle.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return; // let the header buttons work
      const r = panel.getBoundingClientRect();
      originLeft = r.left; originTop = r.top;
      startX = e.clientX; startY = e.clientY;
      dragging = true; moved = 0;
      panel.classList.add('tnt-dragging');
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });

    handle.addEventListener('click', (e) => {
      if (moved > 5) { e.stopPropagation(); e.preventDefault(); moved = 0; }
    }, true);
  }

  /** Position by left/top, clamped so the panel cannot be dragged off-screen. */
  function applyPos(panel, left, top) {
    const w = panel.offsetWidth || 378;
    const maxL = Math.max(0, window.innerWidth - Math.min(w, window.innerWidth));
    const maxT = Math.max(0, window.innerHeight - 40); // keep the header reachable
    panel.style.left = Math.min(Math.max(0, left), maxL) + 'px';
    panel.style.top = Math.min(Math.max(0, top), maxT) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function buildPanel() {
    if (document.getElementById('aleks-tnt-panel')) return;
    (document.head || document.documentElement).appendChild(el('style', { text: CSS }));

    const p = prefs();
    const panel = el('div', { id: 'aleks-tnt-panel' });
    panel.setAttribute('data-theme', p.theme || 'auto');
    if (p.collapsed) panel.classList.add('tnt-collapsed');

    // --- header ---------------------------------------------------------------
    const themeBtn = el('button', { title: `Theme: ${p.theme}`,
      text: THEME_ICON[p.theme] || '◐' });
    themeBtn.onclick = (e) => {
      e.stopPropagation();
      const order = ['auto', 'light', 'dark'];
      const next = order[(order.indexOf(prefs().theme) + 1) % order.length];
      setPrefs({ theme: next });
      applyTheme(panel);
      themeBtn.textContent = THEME_ICON[next];
      themeBtn.title = `Theme: ${next}`;
      const sel = document.getElementById('tnt-theme-select');
      if (sel) sel.value = next;
    };
    const caret = el('button', { title: 'Collapse or expand',
      text: p.collapsed ? '▸' : '▾' });
    const head = el('div', { class: 'tnt-head', title: 'Drag to move' }, [
      el('span', { class: 'tnt-grip', text: '⠿' }),
      el('b', { text: 'ALEKS Time & Topic' }),
      themeBtn,
      el('button', { title: 'Reset position', text: '⤢',
        onclick: (e) => {
          e.stopPropagation();
          setPrefs({ pos: null });
          panel.style.left = ''; panel.style.top = '';
          panel.style.right = '12px'; panel.style.bottom = '12px';
        } }),
      caret,
    ]);
    const toggle = () => {
      const c = panel.classList.toggle('tnt-collapsed');
      caret.textContent = c ? '▸' : '▾';
      setPrefs({ collapsed: c });
    };
    head.onclick = toggle;
    caret.onclick = (e) => { e.stopPropagation(); toggle(); };
    panel.appendChild(head);

    const body = el('div', { class: 'tnt-body' });
    panel.appendChild(body);
    body.appendChild(el('div', { class: 'tnt-status', id: 'aleks-tnt-status' }));

    // --- class ----------------------------------------------------------------
    const fsC = section('class', 'Class', false);
    const codeIn = el('input', { type: 'text', id: 'aleks-tnt-code', readonly: 'readonly',
      tabindex: '-1', placeholder: 'not detected' });
    const aliasIn = el('input', { type: 'text', id: 'aleks-tnt-alias' });

    const refreshClassFields = () => {
      const code = detectClassCode();
      const real = detectClassName();
      codeIn.value = code || '';
      aliasIn.value = aliasFor(code);
      aliasIn.placeholder = real || 'e.g. Period 4';
      aliasIn.disabled = !code;
      const note = document.getElementById('tnt-alias-note');
      if (note) {
        note.textContent = code
          ? (aliasFor(code)
            ? `Exports will show \u201c${aliasFor(code)}\u201d for ${code}` +
              (real ? ` (ALEKS calls it \u201c${real}\u201d).` : '.')
            : `No alias set \u2014 exports will show \u201c${real || code}\u201d.`)
          : 'No class code found on this page, so an alias cannot be stored.';
      }
    };

    aliasIn.onchange = () => {
      const code = detectClassCode();
      if (!code) return;
      setAlias(code, aliasIn.value.trim());
      refreshClassFields();
      renderStatus();
      log(aliasIn.value.trim()
        ? `${code} labelled \u201c${aliasIn.value.trim()}\u201d.`
        : `Alias cleared for ${code}.`);
    };

    fsC.appendChild(el('label', { text: 'Class code (detected)' }, [codeIn]));
    fsC.appendChild(el('div', { class: 'tnt-note',
      text: 'Read-only. This is the storage key \u2014 two sections can share a name, ' +
            'so a typo here would merge their data.' }));
    fsC.appendChild(el('label', { text: 'Alias' }, [aliasIn]));
    fsC.appendChild(el('div', { class: 'tnt-note', id: 'tnt-alias-note' }));
    fsC.appendChild(el('div', { class: 'tnt-note',
      text: 'Stored per class code and applied when you export, so renaming also ' +
            'relabels rows you scraped earlier. Clear it to fall back to the ' +
            'ALEKS name.' }));
    fsC.appendChild(el('button', { class: 'tnt-btn sec', text: 'Re-detect',
      onclick: () => { refreshClassFields(); renderStatus(); } }));
    body.appendChild(fsC);

    // --- breakdown ------------------------------------------------------------
    const fsG = section('breakdown', 'Breakdown', true);
    for (const g of GRANS) {
      const box = el('input', { type: 'checkbox' });
      box.checked = (p.granularities || []).indexOf(g) >= 0;
      box.onchange = () => {
        const cur = new Set(prefs().granularities || []);
        if (box.checked) cur.add(g); else cur.delete(g);
        setPrefs({ granularities: GRANS.filter((x) => cur.has(x)) });
        renderStatus();
      };
      fsG.appendChild(el('label', { class: 'tnt-chk' }, [
        box, el('span', { text: g.charAt(0).toUpperCase() + g.slice(1) }),
      ]));
    }
    fsG.appendChild(el('div', { class: 'tnt-note',
      text: 'Each ticked breakdown is a separate pass over the same months. ' +
            'Day and week cost the same number of page loads as month — the ' +
            'table just returns more columns.' }));
    body.appendChild(fsG);

    // --- months ---------------------------------------------------------------
    const fsM = section('months', 'Months', true);
    const sm = select(monthOpts(), p.startMonth, onRangeChange);
    const sy = select(yearOpts(), p.startYear, onRangeChange);
    const em = select(monthOpts(), p.endMonth, onRangeChange);
    const ey = select(yearOpts(), p.endYear, onRangeChange);
    fsM.appendChild(el('div', { class: 'tnt-row' }, [
      el('label', { text: 'From' }, [sm]), el('label', { text: ' ' }, [sy])]));
    fsM.appendChild(el('div', { class: 'tnt-row' }, [
      el('label', { text: 'To' }, [em]), el('label', { text: ' ' }, [ey])]));

    const skipBox = el('input', { type: 'checkbox' });
    skipBox.checked = !!p.skipJuly;
    skipBox.onchange = onRangeChange;
    fsM.appendChild(el('label', { class: 'tnt-chk' }, [skipBox, el('span', { text: 'Skip July' })]));

    function onRangeChange() {
      // Touching the range pins it: the automatic school year stops overriding.
      setPrefs({
        startMonth: Number(sm.value), startYear: Number(sy.value),
        endMonth: Number(em.value), endYear: Number(ey.value),
        skipJuly: skipBox.checked, selected: null, rangeSetByUser: true,
      });
      renderMonthGrid();
      renderStatus();
      renderRangeNote();
    }

    function renderRangeNote() {
      const note = document.getElementById('tnt-range-note');
      if (!note) return;
      const q = prefs();
      const auto = schoolYearDefaults();
      note.textContent = q.rangeSetByUser
        ? 'Range pinned manually \u2014 it will not roll over in August.'
        : `Following the ${auto.startYear}\u2013${auto.endYear} school year ` +
          'automatically; it rolls over each August.';
    }

    function resetToSchoolYear() {
      const auto = schoolYearDefaults();
      setPrefs(Object.assign({}, auto,
        { rangeSetByUser: false, autoYearKey: auto.startYear, selected: null }));
      sm.value = String(auto.startMonth); sy.value = String(auto.startYear);
      em.value = String(auto.endMonth); ey.value = String(auto.endYear);
      renderMonthGrid();
      renderStatus();
      renderRangeNote();
      log(`Range reset to the ${auto.startYear}\u2013${auto.endYear} school year.`);
    }

    fsM.appendChild(el('div', { class: 'tnt-months', id: 'tnt-month-grid' }));
    fsM.appendChild(el('div', {}, [
      el('button', { class: 'tnt-btn sec', text: 'All', onclick: () => toggleAllMonths(true) }),
      el('button', { class: 'tnt-btn sec', text: 'None', onclick: () => toggleAllMonths(false) }),
      el('button', { class: 'tnt-btn sec', text: 'This school year',
        onclick: resetToSchoolYear }),
    ]));
    fsM.appendChild(el('div', { class: 'tnt-note',
      text: 'Untick any month to skip it — the selection need not be contiguous.' }));
    fsM.appendChild(el('div', { class: 'tnt-note', id: 'tnt-range-note' }));
    renderRangeNote();
    body.appendChild(fsM);

    // --- run ------------------------------------------------------------------
    const fsR = section('run', 'Run', false);
    fsR.appendChild(el('label', { text: 'Pace' }, [
      select([['slow', 'Slow (gentlest)'], ['normal', 'Normal'], ['fast', 'Fast']], p.speed,
        (e) => setPrefs({ speed: e.target.value })),
    ]));
    fsR.appendChild(el('label', { text: 'Months per query' }, [
      select([[1, '1'], [2, '2'], [3, '3'], [4, '4']], p.batchMonths, (e) => {
        setPrefs({ batchMonths: Number(e.target.value) }); renderStatus();
      }),
    ]));
    fsR.appendChild(el('div', { class: 'tnt-note',
      text: 'ALEKS caps a range at 20 weeks, so at most 4 months fit in one query.' }));
    fsR.appendChild(el('button', { class: 'tnt-btn', id: 'tnt-start',
      text: 'Scrape this class', onclick: startRun }));
    fsR.appendChild(el('button', { class: 'tnt-btn warn', id: 'tnt-stop',
      text: 'Stop', onclick: stopRun }));
    fsR.appendChild(el('div', { class: 'tnt-note',
      text: 'For another class: switch class in ALEKS, then press Scrape again. ' +
            'Results accumulate per class code.' }));
    body.appendChild(fsR);

    // --- gradebook ------------------------------------------------------------
    const fsQ = section('gradebook', 'Gradebook', false);
    const quotaIn = el('input', { type: 'text', inputmode: 'numeric' });
    quotaIn.value = String(p.monthlyQuota);
    quotaIn.onchange = () => {
      const v = Number(quotaIn.value);
      if (!Number.isFinite(v) || v < 0) { quotaIn.value = String(prefs().monthlyQuota); return; }
      setPrefs({ monthlyQuota: v });
      log(`Monthly quota set to ${v} topics.`);
    };
    fsQ.appendChild(el('label', { text: 'Topics required per month' }, [quotaIn]));
    fsQ.appendChild(el('div', { class: 'tnt-note',
      text: 'A shortfall carries forward: next month\u2019s topics pay off the debt ' +
            'before counting toward that month, so 24 then 32 gives 8 makeup + ' +
            '24 applied and the balance stays at \u22128.' }));

    const carryBox = el('input', { type: 'checkbox' });
    carryBox.checked = prefs().carrySurplus === true;
    carryBox.onchange = () => setPrefs({ carrySurplus: carryBox.checked });
    fsQ.appendChild(el('label', { class: 'tnt-chk' }, [
      carryBox, el('span', { text: 'Carry surplus forward' }),
    ]));
    fsQ.appendChild(el('div', { class: 'tnt-note',
      text: 'Off (default): surpluses do not bank \u2014 only debt rolls forward, so ' +
            '40 in October does not excuse 24 in November. On: an over-quota month ' +
            'banks credit against later shortfalls.' }));

    const mpIn = el('textarea', { rows: '4', id: 'tnt-mp-input', spellcheck: 'false',
      placeholder: 'MP1, 2026-08-25, 2026-11-07\nMP2, 2027-01-26\nMP3, 2027-04-02, 40' });
    mpIn.value = p.markingPeriods || '';
    const mpNote = el('div', { class: 'tnt-note', id: 'tnt-mp-note' });
    const refreshMpNote = () => {
      const { periods, errors } = parseMarkingPeriods(mpIn.value);
      const q = Number(prefs().monthlyQuota) || 0;
      mpNote.textContent = errors.length
        ? errors.join(' ')
        : (periods.length
          ? periods.map((x) => `${x.name}: ${x.start}→${x.end} (target ` +
              `${x.target == null ? defaultTarget(x, q) + ', derived' : x.target})`).join('\n')
          : 'No marking periods defined.');
      mpNote.style.whiteSpace = 'pre-wrap';
      mpNote.style.color = errors.length ? 'var(--err)' : 'var(--muted)';
    };
    mpIn.onchange = () => { setPrefs({ markingPeriods: mpIn.value }); refreshMpNote(); };
    mpIn.oninput = refreshMpNote;
    fsQ.appendChild(el('label', { text: 'Marking periods' }, [mpIn]));
    fsQ.appendChild(el('div', { class: 'tnt-note',
      text: 'One per line: "Name, start, end" or "Name, end" to continue from the ' +
            'previous one. Add a number for a custom target. Dates as YYYY-MM-DD ' +
            'or M/D/YYYY.' }));
    fsQ.appendChild(mpNote);
    refreshMpNote();
    body.appendChild(fsQ);

    // --- export ---------------------------------------------------------------
    const fsE = section('export', 'Export', false, { id: 'aleks-tnt-export' });
    fsE.appendChild(el('div', { id: 'tnt-data-note', class: 'tnt-note' }));

    // Each dataset gets a Preview and a Download, sharing one matrix builder so
    // what you see is exactly what the file will contain.
    const stamp = () => new Date().toISOString().slice(0, 10);
    const datasets = [
      { label: 'All classes',
        rows: () => rowsForScope(false),
        file: () => `aleks-time-topics-all-${stamp()}.csv` },
      { label: 'This class',
        rows: () => rowsForScope(true),
        file: () => `aleks-time-topics-${String(classId()).replace(/\W+/g, '-')}-${stamp()}.csv` },
    ];
    for (const ds of datasets) {
      fsE.appendChild(el('div', { class: 'tnt-export-row' }, [
        el('span', { class: 'tnt-export-label', text: ds.label }),
        el('button', { class: 'tnt-btn sec', text: 'Preview',
          onclick: () => {
            const r = ds.rows();
            showPreview(combinedMatrix(r), ds.label, r);
          } }),
        el('button', { class: 'tnt-btn', text: 'Download',
          onclick: () => {
            const r = ds.rows();
            const m = combinedMatrix(r);
            if (!m || m.length < 2) { log('Nothing to export yet.', 'warn'); return; }
            deliverCsv(matrixToCsv(m), ds.file());
          } }),
      ]));
    }
    fsE.appendChild(el('div', { class: 'tnt-note',
      text: 'Each export carries everything: the per-period rows plus the monthly ' +
            'ledger and marking-period figures for the month and period each row ' +
            'falls in. The pivot below is an extra view of the same data.' }));

    fsE.appendChild(el('div', { class: 'tnt-row' }, [
      el('label', { text: 'Pivot by' }, [
        select(GRANS.map((g) => [g, g]), p.pivotGran,
          (e) => setPrefs({ pivotGran: e.target.value })),
      ]),
      el('label', { text: 'Value' }, [
        select([['learned', 'Topics learned'], ['attempted', 'Topics attempted'],
          ['minutes', 'Minutes']], p.pivotMetric,
        (e) => setPrefs({ pivotMetric: e.target.value })),
      ]),
    ]));
    const pivotOf = () => {
      const q = prefs();
      return { m: pivotMatrix(rowsForScope(false), q.pivotGran, q.pivotMetric), q };
    };
    fsE.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('span', { class: 'tnt-export-label', text: 'Pivot' }),
      el('button', { class: 'tnt-btn sec', text: 'Preview',
        onclick: () => {
          const { m, q } = pivotOf();
          showPreview(m, `Pivot · ${q.pivotGran} · ${q.pivotMetric}`, rowsForScope(false));
        } }),
      el('button', { class: 'tnt-btn', text: 'Download',
        onclick: () => {
          const { m, q } = pivotOf();
          if (!m) { log(`No ${q.pivotGran} rows stored yet.`, 'warn'); return; }
          deliverCsv(matrixToCsv(m), `aleks-pivot-${q.pivotGran}-${q.pivotMetric}.csv`);
        } }),
    ]));

    fsE.appendChild(el('div', { id: 'aleks-tnt-preview' }));
    fsE.appendChild(el('button', { class: 'tnt-btn warn', text: 'Clear data',
      onclick: () => {
        if (window.confirm('Delete every scraped row from storage?')) {
          store.set(KEY_DATA, []);
          const prev = document.getElementById('aleks-tnt-preview');
          if (prev) prev.textContent = '';
          renderStatus();
          log('Stored data cleared.', 'warn');
        }
      } }));
    body.appendChild(fsE);

    // --- display --------------------------------------------------------------
    const fsD = section('display', 'Display', false);
    const themeSel = select([['auto', 'Auto (follow system)'], ['light', 'Light'],
      ['dark', 'Dark']], p.theme, (e) => {
      setPrefs({ theme: e.target.value });
      applyTheme(panel);
      themeBtn.textContent = THEME_ICON[e.target.value];
      themeBtn.title = `Theme: ${e.target.value}`;
    });
    themeSel.id = 'tnt-theme-select';
    fsD.appendChild(el('label', { text: 'Theme' }, [themeSel]));
    body.appendChild(fsD);

    // --- log ------------------------------------------------------------------
    const fsL = section('log', 'Log', false);
    fsL.appendChild(el('div', { id: 'aleks-tnt-log' }));
    body.appendChild(fsL);

    document.body.appendChild(panel);
    const pos = prefs().pos;
    if (pos && Number.isFinite(pos.left) && Number.isFinite(pos.top)) {
      applyPos(panel, pos.left, pos.top);
    }
    makeDraggable(panel, head);
    window.addEventListener('resize', () => {
      if (!prefs().pos) return;
      const r = panel.getBoundingClientRect();
      applyPos(panel, r.left, r.top); // re-clamp into the new viewport
    });
    refreshClassFields();
    renderMonthGrid();
    renderStatus();
  }

  function renderMonthGrid() {
    const grid = document.getElementById('tnt-month-grid');
    if (!grid) return;
    const p = prefs();
    const cands = candidateMonths(p);
    const sel = p.selected ? new Set(p.selected) : null;
    grid.textContent = '';
    if (!cands.length) {
      grid.appendChild(el('div', { class: 'tnt-note',
        text: 'The end month is before the start month.' }));
      return;
    }
    for (const c of cands) {
      const box = el('input', { type: 'checkbox' });
      box.checked = sel ? sel.has(c.key) : true;
      box.onchange = () => {
        const cur = new Set(prefs().selected || cands.map((x) => x.key));
        if (box.checked) cur.add(c.key); else cur.delete(c.key);
        setPrefs({ selected: Array.from(cur) });
        renderStatus();
      };
      grid.appendChild(el('label', { class: 'tnt-chk' }, [
        box, el('span', { text: `${MONTH_NAMES[c.m - 1].slice(0, 3)} ${c.y}` }),
      ]));
    }
  }

  function toggleAllMonths(on) {
    const cands = candidateMonths();
    setPrefs({ selected: on ? cands.map((c) => c.key) : [] });
    renderMonthGrid();
    renderStatus();
  }

  function renderStatus() {
    const s = document.getElementById('aleks-tnt-status');
    if (!s) return;
    const st = getState();
    const rows = allRows();
    const classes = new Set(rows.map((r) => r.classCode));
    const jobs = planJobs().length;

    let head;
    if (st.active) head = `Running — query ${(st.jobIndex || 0) + 1}/${(st.jobs || []).length}.`;
    else if (st.error) head = 'Stopped: ' + st.error;
    else if (st.done) head = 'Last run finished.';
    else head = 'Idle.';

    const code = detectClassCode();
    s.textContent = `${head} ${selectedMonths().length} month(s) × ` +
      `${activeGrans().join('/')} → ${jobs} quer${jobs === 1 ? 'y' : 'ies'}. ` +
      `Class: ${displayName(code, detectClassName()) || '?'}` +
      `${code ? ' · ' + code : ' · no code found'}.`;

    const note = document.getElementById('tnt-data-note');
    if (note) {
      const byGran = GRANS.map((g) => {
        const n = rows.filter((r) => r.granularity === g).length;
        return n ? `${n} ${g}` : null;
      }).filter(Boolean).join(', ') || 'none';
      note.textContent = `${rows.length} row(s) across ${classes.size} class(es) — ${byGran}.`;
    }
    const start = document.getElementById('tnt-start');
    const stop = document.getElementById('tnt-stop');
    if (start) start.disabled = !!st.active;
    if (stop) stop.disabled = !st.active;
  }

  // ===========================================================================
  // Boot
  // ---------------------------------------------------------------------------
  // ALEKS is a single-page app on a hash route, so switching reports mutates
  // only the fragment: no load, and this script is not re-run. We watch
  // hashchange and history for that, and rely on stored state for real reloads.
  // ===========================================================================
  async function init() {
    if (!onReportRoute()) return;
    if (!await waitFor(() => $(SEL.table) || $(SEL.periodGroup), 60000, 500)) return;
    syncSchoolYear();
    const fresh = !document.getElementById('aleks-tnt-panel');
    buildPanel();
    // init() runs on load and again from the history hooks; only announce the
    // panel the once it is actually built.
    if (fresh) log('Panel ready — Time & Topic report detected.');
    bootstrap();
  }

  function onRouteChange() {
    setTimeout(() => {
      const panel = document.getElementById('aleks-tnt-panel');
      if (!onReportRoute()) {
        if (panel) panel.style.display = 'none';
        return;
      }
      if (!panel) { init(); return; }
      panel.style.display = '';
      const code = detectClassCode();
      const c = document.getElementById('aleks-tnt-code');
      const a = document.getElementById('aleks-tnt-alias');
      if (c) c.value = code || '';
      if (a) { a.value = aliasFor(code); a.placeholder = detectClassName() || 'e.g. Period 4'; }
      renderStatus();
    }, 800);
  }

  window.addEventListener('hashchange', onRouteChange);
  ['pushState', 'replaceState'].forEach((m) => {
    const orig = history[m];
    history[m] = function () { const r = orig.apply(this, arguments); onRouteChange(); return r; };
  });
  window.addEventListener('popstate', onRouteChange);

  init();
})();
