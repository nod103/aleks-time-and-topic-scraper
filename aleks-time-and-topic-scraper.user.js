// ==UserScript==
// @name         ALEKS Time & Topic Scraper
// @namespace    https://github.com/nod103/aleks-time-and-topic-scraper
// @version      2.10.0
// @description  Scrape time and topics learned per student from the ALEKS Class Time & Topic report by month, week or day, then export CSV.
// @author       NOD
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
      classKeys: [],            // class keys ticked for a multi-class run
      monthRules: {},           // month -> {on, quota}; set by the teacher only
      exportScope: 'all',       // 'all' | 'class' -- governs every export action
      exportView: 'summary',    // summary | monthly | pivot | rows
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
    filterConfirm: '[data-testid="stm-class-tnt-filter-dialog-button"]',
    classDropdown: '[data-testid="stm-breadcrumb-element-class-dropdown-button"]',
    classSearch: '[data-testid="stm-breadcrumb-element-class-searchable-droplist-searchbar-input"]',
    classOption: '[data-testid^="stm-breadcrumb-class-option-"]',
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

  // ===========================================================================
  // Redraw
  // ---------------------------------------------------------------------------
  // Anything that changes an alias or the stored rows calls refreshUi(). It does
  // not need to know what is currently on screen: buildPanel registers its own
  // renderers here, and the student report redraws itself if it is open. Before
  // this existed, renaming a class updated the field you typed in and nothing
  // else, so the list below it kept the old name until you re-detected.
  // ===========================================================================
  const UI_HOOKS = [];
  const onUiRefresh = (fn) => { UI_HOOKS.push(fn); };

  /** The key of the student whose report is open, or null. */
  let reportOpenKey = null;

  function refreshUi() {
    for (const fn of UI_HOOKS) {
      // One renderer belonging to a panel that has since been rebuilt must not
      // stop the rest from redrawing.
      try { fn(); } catch (e) { /* ignore */ }
    }
    if (reportOpenKey) showStudentReport(reportOpenKey);
  }

  const classId = () => detectClassCode() || detectClassName() || '(unknown class)';

  const aliasFor = (code) => (prefs().aliases || {})[code] || '';

  function setAlias(code, label) {
    if (!code) return;
    const next = Object.assign({}, prefs().aliases || {});
    if (label) next[code] = label; else delete next[code];
    setPrefs({ aliases: next });
    refreshUi();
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

    // The filter dialog's confirm button, as the live page serves it. Its label
    // is "Done", not "Apply".
    if (!btn) btn = $(SEL.filterConfirm, root) || $(SEL.filterConfirm);
    if (!btn) {
      btn = $$('[data-testid$="-save-button"], [data-testid$="-apply-button"], ' +
        '[data-testid$="-submit-button"], [data-testid$="-filter-dialog-button"]', root)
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
    refreshUi();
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
  /**
   * classes: [{key, name}] to walk, or null for "whatever class is open".
   * Class is the outer loop so each switch happens once, not once per query.
   */
  function planJobs(classes) {
    const jobs = [];
    const list = (classes && classes.length) ? classes : [null];
    for (const cls of list) {
      for (const gran of activeGrans()) {
        for (const batch of planBatches()) {
          jobs.push({ gran, batch, cls: cls ? { key: cls.key, name: cls.name } : null });
        }
      }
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
          const nCls = new Set(jobs.map((j) => (j.cls ? j.cls.key : 'current'))).size;
          log(`Finished ${jobs.length} quer${jobs.length === 1 ? 'y' : 'ies'} across ` +
              `${nCls} class${nCls === 1 ? '' : 'es'}. Open a student report, ` +
              'or download the workbook.', 'ok');
          break;
        }

        const { gran, batch, cls: wantCls } = jobs[st.jobIndex];
        const want = batchRange(batch);

        // Switch class only when this job belongs to a different one. The
        // check is against the page's own code, so a reload mid-run resumes
        // in the right place rather than scraping whatever happens to be open.
        if (wantCls && codeKey(detectClassCode()) !== wantCls.key) {
          log(`Query ${st.jobIndex + 1}/${jobs.length} · switching to ` +
              `${wantCls.name || wantCls.key}…`);
          await switchToClass(wantCls.key);
          log(`Now on ${detectClassName() || '(class)'} (${detectClassCode()}).`, 'ok');
        }

        log(`Query ${st.jobIndex + 1}/${jobs.length} · ${gran} · ` +
            batch.map((b) => `${pad2(b.m)}/${b.y}`).join(', '));

        await ensurePeriod(gran);
        const prevSig = tableSignature();
        await openFilterDialog();
        await setDateRange(want.start, want.end);
        await applyDialog();
        await waitForTable(batch, gran, want, prevSig);

        // Read the class from the page, never from the run's opening state:
        // a multi-class run changes class part way through.
        const cls = { code: detectClassCode() || classId(), name: detectClassName() };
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

  /** classes: null for the current class only, or a list from listClasses(). */
  function startRun(classes) {
    const jobs = planJobs(classes);
    if (!jobs.length) { log('Nothing selected to scrape.', 'warn'); return; }
    const code = detectClassCode();
    const name = detectClassName();
    if (!code && !(classes && classes.length)) {
      log('Class code not found — rows could be merged with another section ' +
          'of the same name.', 'warn');
    }
    const shown = displayName(code, name);
    setState({
      active: true, done: false, error: null,
      jobs, jobIndex: 0, startedAt: Date.now(),
      classCode: code || name || '(unknown class)',
      className: name || '',
      classLabel: [shown, code].filter(Boolean).join(' · '),
    });
    if (classes && classes.length) {
      log(`Starting ${classes.length} class${classes.length === 1 ? '' : 'es'}: ` +
          `${jobs.length} quer${jobs.length === 1 ? 'y' : 'ies'} across ` +
          `${activeGrans().join(', ')}. Leave this tab open.`);
    } else {
      log(`Starting ${shown || '(class)'}${code ? ' (' + code + ')' : ''}: ` +
          `${jobs.length} quer${jobs.length === 1 ? 'y' : 'ies'} across ` +
          `${activeGrans().join(', ')}.`);
    }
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
   * ("Delacroix Mbeki, Amara" style), so round-tripping through CSV text would mean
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
        r.time, r.minutes, r.learned, r.attempted, r.totalTimeInAleks, humanStamp(r.scrapedAt)]);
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
    // 'combined' shows learned/attempted in one cell, as ALEKS prints it.
    const pick = (r) => {
      if (metric === 'minutes') return r.minutes;
      if (metric === 'attempted') return r.attempted;
      if (metric === 'combined') {
        if (r.learned == null && r.attempted == null) return null;
        return `${r.learned == null ? '' : r.learned}/${r.attempted == null ? '' : r.attempted}`;
      }
      return r.learned;
    };

    const byStudent = new Map();
    for (const r of subset) {
      const sk = `${r.classCode}|${r.student}`;
      if (!byStudent.has(sk)) {
        byStudent.set(sk, { code: r.classCode, name: r.className, student: r.student, cells: {} });
      }
      byStudent.get(sk).cells[r.periodStart] = pick(r);
    }
    const out = [['ClassCode', 'ClassName', 'Student'].concat(keys)
      .concat(['Total', 'ExportedAt'])];
    const exportedAt = nowStamp();
    const sorted = Array.from(byStudent.values()).sort((a, b) =>
      (a.code || '').localeCompare(b.code || '') || a.student.localeCompare(b.student));
    for (const s of sorted) {
      let total = 0;
      const cells = keys.map((k) => {
        const v = s.cells[k];
        if (typeof v === 'number') total += v;
        return v == null ? '' : v;
      });
      // A combined cell is text, so a numeric total would be meaningless there.
      out.push([s.code, displayName(s.code, s.name), s.student].concat(cells)
        .concat([metric === 'combined' ? '' : Math.round(total * 100) / 100, exportedAt]));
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

  /**
   * ISO is what gets stored and compared; this is what people read.
   * "2026-12-27T18:45:02.123Z" -> "2026-12-27 01:45 PM", in local time.
   */
  function humanStamp(iso8601) {
    if (!iso8601) return '';
    const d = new Date(iso8601);
    if (Number.isNaN(d.getTime())) return String(iso8601);
    const two = (n) => String(n).padStart(2, '0');
    const ampm = d.getHours() >= 12 ? 'PM' : 'AM';
    const h12 = (d.getHours() % 12) || 12;
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
      `${two(h12)}:${two(d.getMinutes())} ${ampm}`;
  }
  const shortStamp = humanStamp;
  const nowStamp = () => humanStamp(new Date().toISOString());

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
  /**
   * True while a calendar month is still running, or has not started.
   * The requirement for such a month is not due, so it is not counted as debt.
   */
  function monthIsUnfinished(y, m, now) {
    const d = now || new Date();
    const curY = d.getFullYear();
    const curM = d.getMonth() + 1;
    return y > curY || (y === curY && m >= curM);
  }

  /**
   * Days still available in a month that has not finished, counting today.
   * 0 for a month already over.
   */
  function daysLeftIn(y, m, now) {
    const d = now || new Date();
    if (!monthIsUnfinished(y, m, d)) return 0;
    const lastDay = new Date(y, m, 0).getDate();
    if (y > d.getFullYear() || m > (d.getMonth() + 1)) return lastDay;  // not started
    return Math.max(0, lastDay - d.getDate() + 1);
  }

  /** School-year month order: August first, July last. */
  const SCHOOL_MONTHS = [8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6, 7];

  /**
   * Per-month rules, entirely the teacher's. Nothing is inferred: a month is
   * counted unless it is switched off, and its requirement is the base quota
   * unless a number is typed for it.
   *
   *   { "8": { on: false },            August not counted at all
   *     "6": { on: true, quota: 16 } } June needs 16 instead of the base
   */
  function monthRules() {
    const raw = prefs().monthRules || {};
    const out = {};
    for (const m of SCHOOL_MONTHS) {
      const r = raw[m] || raw[String(m)] || {};
      const q = (r.quota === '' || r.quota == null) ? null : Number(r.quota);
      out[m] = { on: r.on !== false, quota: Number.isFinite(q) ? q : null };
    }
    return out;
  }

  /** The quota that applies to a given calendar month. */
  const quotaFor = (month, base, overrides) =>
    (overrides && overrides[month] != null ? overrides[month] : base);

  /** The override object the ledger wants, built from the teacher's rules. */
  function ledgerOverrides(base) {
    const rules = monthRules();
    const map = { __off: {} };
    for (const m of SCHOOL_MONTHS) {
      if (!rules[m].on) map.__off[m] = true;
      else if (rules[m].quota != null) map[m] = rules[m].quota;
    }
    return map;
  }

  function ledgerRecords(rows, quota, carrySurplus, overrides) {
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
        // A month the teacher switched off is left out of the ledger entirely:
        // no requirement, no balance change, no row.
        if (overrides && overrides.__off && overrides.__off[m]) continue;
        const required = quotaFor(m, quota, overrides);
        const q = applyQuota(balance, completed, required, carrySurplus);

        // An unfinished month is scored exactly like any other: the shortfall is
        // how far short they are RIGHT NOW, and the balance is where they would
        // stand if the month ended today. Zeroing it was worse than useless --
        // an opening of -10 against 24 done collapsed to a balance of 0, which
        // read as "caught up" while 18 topics were still outstanding. The fact
        // that the month is still running is reported alongside the figures
        // instead of being folded into them.
        const pending = monthIsUnfinished(y, m);
        balance = q.closing;
        const f = freshness(src);
        out.push({ classCode: p.classCode, className: p.className, student: p.student,
          monthKey: mk, y, m, source, quota: required, completed, attempted, pending,
          daysLeft: pending ? daysLeftIn(y, m) : 0,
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

  /**
   * "Every record": exactly what was read off the table, one row per student
   * per period, and nothing else. The ledger used to be repeated onto every
   * row here; it now lives on its own tabs, because repeating a monthly figure
   * across thirty daily rows reads like thirty different numbers.
   */
  function combinedMatrix(rows) {
    const exportedAt = nowStamp();
    const head = ['ClassCode', 'ClassName', 'Student', 'Granularity', 'PeriodStart',
      'PeriodEnd', 'PeriodLabel', 'DayOfWeek', 'Year', 'Month', 'MonthName',
      'Time', 'Minutes', 'TopicsLearned', 'TopicsAttempted', 'TotalTimeInALEKS',
      'ScrapedAt', 'ExportedAt'];
    const out = [head];
    for (const r of rows.slice().sort(byPeriod)) {
      out.push([r.classCode, displayName(r.classCode, r.className), r.student,
        r.granularity, r.periodStart, r.periodEnd, r.periodLabel, r.dayOfWeek,
        r.year, pad2(r.month), MONTH_NAMES[r.month - 1], r.time, r.minutes,
        r.learned, r.attempted, r.totalTimeInAleks, humanStamp(r.scrapedAt), exportedAt]);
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
    // Every matrix this panel builds puts ClassCode first and Student third, so
    // a preview row can open that student's report.
    const ciCode = head.indexOf('ClassCode');
    const ciStudent = head.indexOf('Student');
    const clickable = ciCode >= 0 && ciStudent >= 0;
    for (const row of bodyRows.slice(0, PREVIEW_CAP)) {
      const tr = el('tr', {}, row.map((c) =>
        el('td', { text: c == null || c === '' ? '—' : String(c) })));
      if (clickable && row[ciStudent]) {
        tr.className = 'tnt-clickable';
        tr.title = `Open the report for ${row[ciStudent]}`;
        tr.onclick = () => showStudentReport(`${row[ciCode]}|${row[ciStudent]}`);
      }
      tbody.appendChild(tr);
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
  // XLSX writer
  // ---------------------------------------------------------------------------
  // An .xlsx is a ZIP of OOXML parts. Entries are written STORED (uncompressed)
  // so no deflate implementation is needed -- Excel, LibreOffice and Google
  // Sheets all accept that. Hand-rolled on purpose: pulling SheetJS in over
  // @require would fetch ~900 KB of third-party code into every ALEKS page load,
  // alongside student data, and would not work offline.
  // ===========================================================================
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  const bytesOf = (str) => new TextEncoder().encode(str);

  function dosDateTime(d) {
    return {
      time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) |
        (Math.floor(d.getSeconds() / 2) & 31),
      date: (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) |
        (d.getDate() & 31),
    };
  }

  /** files: [{name, data: Uint8Array}] -> Uint8Array of a ZIP archive. */
  function zipStore(files) {
    const { time, date } = dosDateTime(new Date());
    const chunks = [];
    const central = [];
    let offset = 0;
    const u16 = (v) => [v & 0xFF, (v >>> 8) & 0xFF];
    const u32 = (v) => [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF];

    for (const f of files) {
      const name = bytesOf(f.name);
      const crc = crc32(f.data);
      const local = [].concat(u32(0x04034b50), u16(20), u16(0), u16(0), u16(time), u16(date),
        u32(crc), u32(f.data.length), u32(f.data.length), u16(name.length), u16(0));
      chunks.push(new Uint8Array(local), name, f.data);
      central.push({ name, crc, size: f.data.length, offset });
      offset += local.length + name.length + f.data.length;
    }
    const cdStart = offset;
    for (const c of central) {
      const hdr = [].concat(u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(time),
        u16(date), u32(c.crc), u32(c.size), u32(c.size), u16(c.name.length),
        u16(0), u16(0), u16(0), u16(0), u32(0), u32(c.offset));
      chunks.push(new Uint8Array(hdr), c.name);
      offset += hdr.length + c.name.length;
    }
    chunks.push(new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0),
      u16(central.length), u16(central.length), u32(offset - cdStart), u32(cdStart), u16(0))));

    const out = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  const xmlEsc = (v) => String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
    // Control characters are illegal in XML 1.0 and would corrupt the file.
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');

  /** 0 -> A, 25 -> Z, 26 -> AA. */
  function colName(i) {
    let s2 = '';
    let n = i;
    for (;;) {
      s2 = String.fromCharCode(65 + (n % 26)) + s2;
      n = Math.floor(n / 26) - 1;
      if (n < 0) break;
    }
    return s2;
  }

  function sheetXml(matrix) {
    const rows = matrix.map((row, r) => {
      const cells = row.map((v, c) => {
        if (v == null || v === '') return '';
        const ref = colName(c) + (r + 1);
        if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
        return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
      }).join('');
      return `<row r="${r + 1}">${cells}</row>`;
    }).join('');
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" ' +
      'activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      `<sheetData>${rows}</sheetData></worksheet>`;
  }

  /** sheets: [{name, matrix}] -> Uint8Array of an .xlsx file. */
  function buildXlsx(sheets) {
    const safe = [];
    const used = new Set();
    for (const sh of sheets) {
      // Excel sheet names: at most 31 chars, none of : \ / ? * [ ], and unique.
      let n = String(sh.name).replace(/[:\\/?*[\]]/g, ' ').slice(0, 31).trim() || 'Sheet';
      let i = 2;
      while (used.has(n.toLowerCase())) n = `${n.slice(0, 28)} ${i++}`;
      used.add(n.toLowerCase());
      safe.push({ name: n, matrix: sh.matrix });
    }

    const files = [
      { name: '[Content_Types].xml', data: bytesOf(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        safe.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ` +
          'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
        '</Types>') },
      { name: '_rels/.rels', data: bytesOf(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>') },
      { name: 'xl/workbook.xml', data: bytesOf(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        safe.map((sh, i) => `<sheet name="${xmlEsc(sh.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
        '</sheets></workbook>') },
      { name: 'xl/_rels/workbook.xml.rels', data: bytesOf(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        safe.map((_, i) => `<Relationship Id="rId${i + 1}" ` +
          'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" ' +
          `Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
        '</Relationships>') },
    ];
    safe.forEach((sh, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`,
      data: bytesOf(sheetXml(sh.matrix)) }));
    return zipStore(files);
  }

  /** Download arbitrary bytes, with the same iOS caveats as the CSV path. */
  function deliverBytes(bytes, filename, mime) {
    try {
      const blob = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 4000);
      log(`${filename} downloaded (${Math.round(bytes.length / 1024)} KB).`, 'ok');
      return true;
    } catch (e) {
      log(`Could not download ${filename}: ${e.message}`, 'err');
      return false;
    }
  }

  // ===========================================================================
  // Class switching
  // ---------------------------------------------------------------------------
  // The breadcrumb's class droplist carries the class code inside each option's
  // testid, lowercased and with the hyphen dropped:
  //   data-testid="stm-breadcrumb-class-option-algebra-1b-adcjwnvqm3"
  // That is the only reliable identifier -- several sections share the name
  // "Algebra 1B", and the page URL is identical for all of them because the
  // active class lives in server-side session state.
  // ===========================================================================
  const codeKey = (code) => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  /** Open the class droplist and return its option elements. */
  async function openClassList() {
    let opts = $$(SEL.classOption);
    if (opts.length) return opts;
    const btn = $(SEL.classDropdown);
    if (!btn) throw new Error('No class dropdown on this page.');
    if (btn.getAttribute('aria-expanded') !== 'true') {
      humanClick(btn);
      await jitter(350, 700);
    }
    // waitFor returns null on timeout rather than throwing.
    opts = await waitFor(() => {
      const list = $$(SEL.classOption);
      return list.length ? list : null;
    }, 6000);
    if (!opts) throw new Error('The class list did not open.');
    return opts;
  }

  async function closeClassList() {
    const btn = $(SEL.classDropdown);
    if (btn && btn.getAttribute('aria-expanded') === 'true') {
      humanClick(btn);
      await jitter(200, 450);
    }
  }

  /**
   * Every class the breadcrumb offers: {code, key, name, students, testid}.
   * "New Sub-Class" and anything without a code suffix is skipped.
   */
  async function listClasses() {
    const opts = await openClassList();
    const out = [];
    for (const o of opts) {
      const tid = o.getAttribute('data-testid') || '';
      if (/sub-class-creation/i.test(tid)) continue;
      const tail = tid.replace(/^stm-breadcrumb-class-option-/, '');
      const key = tail.split('-').pop() || '';
      // Class codes are two blocks of 4-6 alphanumerics; the testid drops the
      // hyphen, so the tail is 8-12 characters with at least one digit.
      if (!/^[a-z0-9]{8,14}$/.test(key)) continue;
      const nameEl = o.querySelector('.element-content .aleks-typography');
      const name = nameEl ? nameEl.textContent.trim() : '';
      const rightTxt = (o.querySelector('.right-content') || {}).textContent || '';
      const nStud = (rightTxt.match(/(\d+)\s*\)?\s*$/) || [])[1];
      out.push({ key, testid: tid, name,
        students: nStud ? Number(nStud) : null,
        selected: /(^|\s)selected(\s|$)/.test(o.className) });
    }
    return out;
  }

  /**
   * Switch to a class by its key (code with the hyphen removed, lowercased).
   * Resolves once the page's own class code matches, so callers never scrape
   * the previous class's table by mistake.
   */
  async function switchToClass(key) {
    const before = codeKey(detectClassCode());
    if (before && before === key) return true;
    const opts = await openClassList();
    const target = opts.find((o) =>
      (o.getAttribute('data-testid') || '').endsWith('-' + key));
    if (!target) {
      await closeClassList();
      throw new Error(`No class in the dropdown matches ${key}.`);
    }
    log('Switching class\u2026');
    humanClick(target);
    await jitter(900, 1500);
    const arrived = await waitFor(
      () => (codeKey(detectClassCode()) === key ? true : null), 25000);
    if (!arrived) {
      throw new Error(`The page never reported class ${key} after switching. ` +
        `It still reads ${detectClassCode() || 'no code'}.`);
    }
    // The report table reloads after the class changes; wait for it too.
    const table = await waitFor(() => ($(SEL.table) ? true : null), 25000);
    if (!table) throw new Error('The report table did not reload after switching class.');
    await jitter(400, 900);
    return true;
  }

  // ===========================================================================
  // Workbook assembly
  // ---------------------------------------------------------------------------
  // One .xlsx with a tab per view, so the true monthly figures and the running
  // balance sit side by side instead of in separate downloads.
  // ===========================================================================
  /**
   * "Delacroix Mbeki, Amara" -> "ADM";  "Amara Delacroix" -> "AD".
   * Used in filenames so a download never carries a student's name.
   */
  function initialsOf(name) {
    const raw = String(name || '').trim();
    if (!raw) return 'NA';
    // ALEKS prints "Last, First Middle"; put the given name first.
    const parts = raw.includes(',')
      ? raw.split(',').reverse().join(' ').trim().split(/\s+/)
      : raw.split(/\s+/);
    const letters = parts.map((w) => w.replace(/[^A-Za-z]/g, '').charAt(0).toUpperCase())
      .filter(Boolean);
    return letters.join('').slice(0, 4) || 'NA';
  }

  const slug = (v) => String(v || '').trim().replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'untitled';

  /** YYYY-MM-DD-{ClassAlias}-{Item}[-{Initials}] */
  function exportName(classLabel, item, initials, ext) {
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
    return [day, slug(classLabel), slug(item), initials ? slug(initials) : null]
      .filter(Boolean).join('-') + '.' + ext;
  }

  /**
   * One row per student: the totals, the final balance, and a column per month.
   * This is the shape people actually read -- a student is one line, not twelve.
   */
  function studentSummaryMatrix(records, monthKeys) {
    const byStudent = new Map();
    for (const r of records) {
      const k = `${r.classCode}|${r.student}`;
      if (!byStudent.has(k)) byStudent.set(k, []);
      byStudent.get(k).push(r);
    }
    const keys = monthKeys || Array.from(new Set(records.map((r) => r.monthKey))).sort();
    const head = ['Class', 'Student', 'MonthsWithData', 'TopicsCompleted', 'TopicsRequired',
      'FinalBalance', 'Standing', 'MinutesInAleks']
      .concat(keys.map((k) => `Did ${k}`))
      .concat(keys.map((k) => `Balance ${k}`))
      .concat(['ExportedAt']);
    const exportedAt = nowStamp();
    const out = [head];
    for (const k of Array.from(byStudent.keys()).sort()) {
      const recs = byStudent.get(k).slice().sort((a, b) => a.monthKey < b.monthKey ? -1 : 1);
      const r0 = recs[0];
      const byMonth = new Map(recs.map((r) => [r.monthKey, r]));
      const did = recs.reduce((a, r) => a + (r.completed || 0), 0);
      const need = recs.reduce((a, r) => a + (r.quota || 0), 0);
      const mins = recs.reduce((a, r) => a + (r.minutes || 0), 0);
      const last = recs[recs.length - 1];
      const bal = last ? last.q.closing : 0;
      out.push([displayName(r0.classCode, r0.className) || r0.classCode, r0.student,
        recs.length, did, need, bal, bal < 0 ? 'Behind' : 'On track', round2(mins)]
        .concat(keys.map((mk) => (byMonth.has(mk) ? byMonth.get(mk).completed : '')))
        .concat(keys.map((mk) => (byMonth.has(mk) ? byMonth.get(mk).q.closing : '')))
        .concat([exportedAt]));
    }
    return out;
  }

  function monthlyMatrix(records) {
    const head = ['Class', 'Student', 'Month', 'TopicsCompleted', 'TopicsRequired',
      'OpeningBalance', 'CountedAsMakeup', 'CountedTowardThisMonth',
      'StillShortThisMonth', 'AboveRequirement', 'ClosingBalance', 'MonthStatus',
      'TopicsAttempted', 'MinutesInAleks', 'FiguresFrom', 'LastScraped', 'ExportedAt'];
    const exportedAt = nowStamp();
    const out = [head];
    for (const r of records) {
      out.push([displayName(r.classCode, r.className) || r.classCode, r.student,
        r.monthKey, r.completed, r.quota, r.q.opening, r.q.makeup, r.q.applied,
        r.q.shortfall, r.q.surplus, r.q.closing,
        r.pending ? `in progress (${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'} left)`
          : 'complete', r.attempted, r.minutes,
        r.source, humanStamp(r.newest), exportedAt]);
    }
    return out;
  }

  function markingPeriodMatrix(records) {
    const head = ['Class', 'Student', 'MarkingPeriod', 'StartDate', 'EndDate',
      'TopicsCompleted', 'TopicsRequired', 'OpeningBalance', 'CountedAsMakeup',
      'CountedTowardThisPeriod', 'StillShortThisPeriod', 'AboveRequirement',
      'ClosingBalance', 'DaysInPeriod', 'DaysCovered', 'PercentCovered',
      'FiguresFrom', 'ExportedAt'];
    const exportedAt = nowStamp();
    const out = [head];
    for (const r of records) {
      out.push([displayName(r.classCode, r.className) || r.classCode, r.student,
        r.mp.name, r.mp.start, r.mp.end, r.completed, r.target, r.q.opening,
        r.q.makeup, r.q.applied, r.q.shortfall, r.q.surplus, r.q.closing,
        r.days, r.covered, r.coverage, r.source, exportedAt]);
    }
    return out;
  }

  function infoMatrix(rows, periods, overrides) {
    const p = prefs();
    const f = freshness(rows);
    const classes = new Map();
    rows.forEach((r) => classes.set(r.classCode, displayName(r.classCode, r.className)));
    const counts = GRANS.map((g) => [`Rows (${g})`, rows.filter((r) => r.granularity === g).length]);
    return [
      ['Field', 'Value'],
      ['Generated', nowStamp()],
      ['Source', 'ALEKS Class Time & Topic report'],
      ['Scraper version', '2.10.0'],
      ['Oldest scrape in this export', shortStamp(f.oldest)],
      ['Newest scrape in this export', shortStamp(f.newest)],
      ['Total rows', rows.length],
    ].concat(counts).concat([
      ['Classes', Array.from(classes.entries()).map(([c, n]) => `${n} (${c})`).join('; ')],
      ['Monthly quota', Number(p.monthlyQuota) || 0],
      ['Months not counted', (() => {
        const off = Object.keys((overrides && overrides.__off) || {});
        return off.length ? off.sort((a, b) => a - b)
          .map((m) => MONTH_NAMES[m - 1]).join(', ') : 'none';
      })()],
      ['Months with their own requirement', (() => {
        const ks = Object.keys(overrides || {}).filter((k) => k !== '__off');
        return ks.length ? ks.sort((a, b) => a - b)
          .map((m) => `${MONTH_NAMES[m - 1]} = ${overrides[m]}`).join('; ')
        : 'none (every counted month uses the base quota)';
      })()],
      ['Carry surplus forward', p.carrySurplus === true ? 'yes' : 'no'],
      ['Marking periods', periods.length
        ? periods.map((x) => `${x.name} ${x.start}..${x.end}`).join('; ') : 'none defined'],
      ['Note', 'A blank topic count means ALEKS reported no data for that period, ' +
        'which is not the same as zero. Months never scraped are absent from the ' +
        'Monthly tab and the balance carries across the gap.'],
    ]);
  }

  function buildWorkbook(rows) {
    const p = prefs();
    const quota = Number(p.monthlyQuota) || 0;
    const carry = p.carrySurplus;
    const { periods, errors } = parseMarkingPeriods(p.markingPeriods);
    errors.forEach((e) => log(e, 'warn'));
    const ov = ledgerOverrides();
    const led = ledgerRecords(rows, quota, carry, ov);
    const mps = markingPeriodRecords(rows, periods, quota, carry);
    const monthKeys = Array.from(new Set(led.map((r) => r.monthKey))).sort();
    // Info first: it says what the rest of the file is and when it was taken.
    const sheets = [
      { name: 'Info', matrix: infoMatrix(rows, periods, ov.map) },
      { name: 'Summary by student', matrix: led.length
        ? studentSummaryMatrix(led, monthKeys)
        : [['Nothing scraped yet']] },
      { name: 'Monthly detail', matrix: led.length ? monthlyMatrix(led)
        : [['Nothing scraped yet']] },
    ];
    // A pivot tab for every granularity that actually has rows, so one workbook
    // can be pivoted by week AND by month rather than only by the dropdown's
    // current pick. The dropdown still chooses the metric.
    for (const g of GRANS) {
      const m = pivotMatrix(rows, g, p.pivotMetric);
      if (m) sheets.push({ name: `Pivot ${g}`, matrix: m });
    }
    if (sheets.length === 3) sheets.push({ name: 'Pivot', matrix: [['Nothing scraped yet']] });
    if (mps.length) sheets.push({ name: 'Marking periods', matrix: markingPeriodMatrix(mps) });
    sheets.push({ name: 'Every record', matrix: combinedMatrix(rows) });
    return sheets;
  }

  // ===========================================================================
  // Chart
  // ---------------------------------------------------------------------------
  // One student, months across. Each column is the TRUE number of topics done
  // that month, split into makeup / applied / surplus so "did 40 but 8 was
  // makeup" is visible; the quota is a reference line; the carried deficit hangs
  // below the zero line. Both measures are counts of topics, so they share one
  // axis -- never a second y-scale.
  // ===========================================================================
  const CHART = {
    light: { surface: '#ffffff', ink: '#191919', ink2: '#666666', grid: '#e7e7e7',
      applied: '#257de0', makeup: '#f47230', surplus: '#00b894', deficit: '#dc3c3d' },
    dark: { surface: '#182020', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030',
      applied: '#338ced', makeup: '#e76624', surplus: '#00a888', deficit: '#dc3c3d' },
  };

  function chartTheme() {
    const t = prefs().theme;
    if (t === 'dark') return CHART.dark;
    if (t === 'light') return CHART.light;
    return (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
      ? CHART.dark : CHART.light;
  }

  const svgEsc = xmlEsc;

  /**
   * records: ledger records for ONE student, in month order.
   * Returns SVG markup, standalone so it can be saved straight to a file.
   */
  function buildChartSvg(records, title, subtitle) {
    const c = chartTheme();
    const quota = records.length ? records[0].quota : 0;  // gutter sizing only
    const n = records.length;
    const colW = 58;
    const padL = 46;
    // Right gutter holds the quota label outside the plot, so it can never land
    // on top of the last column's value.
    const padR = quota > 0 ? 62 : 16;
    let padT = 62;   // set properly once the subtitle has been wrapped
    const padB = records.some((r) => r.pending) ? 64 : 54;
    const plotW = Math.max(n * colW, 180);
    const plotH = 220;

    // Only legend entries that actually appear in this student's data.
    const legend = [['Applied to month', c.applied, records.some((r) => r.q.applied > 0)],
      ['Makeup', c.makeup, records.some((r) => r.q.makeup > 0)],
      ['Above quota', c.surplus, records.some((r) => r.q.surplus > 0)],
      ['Carried deficit', c.deficit, records.some((r) => r.q.closing < 0)]]
      .filter((x) => x[2]);
    // ~6.2px per character at font-size 10, plus the swatch and the gap.
    const legendW = legend.reduce((a, x) => a + 24 + x[0].length * 6.2, 0);

    const W = Math.max(padL + plotW + padR, padL + Math.ceil(legendW) + 8, 340);

    // The subtitle carries real information now (what is still outstanding and
    // how long is left), so it has to wrap rather than run off the edge.
    const wrapText = (text, maxChars, maxLines) => {
      const words = String(text || '').split(/\s+/).filter(Boolean);
      const lines = [];
      let line = '';
      for (const w of words) {
        const next = line ? `${line} ${w}` : w;
        if (next.length <= maxChars) { line = next; continue; }
        if (line) lines.push(line);
        line = w;
        if (lines.length === maxLines) break;
      }
      if (line && lines.length < maxLines) lines.push(line);
      return lines;
    };
    const subLines = subtitle
      ? wrapText(subtitle, Math.max(24, Math.floor((W - padL - 10) / 5.4)), 3) : [];
    padT = 30 + Math.max(1, subLines.length) * 14 + 8;

    const H = padT + plotH + padB;

    const maxTop = Math.max(quota, ...records.map((r) => r.completed), 1);
    const minBot = Math.min(0, ...records.map((r) => r.q.closing));
    const hi = Math.ceil(maxTop * 1.12);
    const lo = Math.floor(minBot * 1.1) - (minBot < 0 ? 2 : 0);
    const span = (hi - lo) || 1;
    const y = (v) => padT + plotH - ((v - lo) / span) * plotH;
    const zeroY = y(0);

    const parts = [];
    parts.push(`<rect width="${W}" height="${H}" fill="${c.surface}"/>`);
    parts.push(`<text x="${padL}" y="24" fill="${c.ink}" font-size="14" ` +
      `font-weight="600" font-family="system-ui,sans-serif">${svgEsc(title)}</text>`);
    subLines.forEach((line, i) => {
      parts.push(`<text x="${padL}" y="${40 + i * 14}" fill="${c.ink2}" font-size="11" ` +
        `font-family="system-ui,sans-serif">${svgEsc(line)}</text>`);
    });

    // Gridlines and y labels at a round step.
    const step = span <= 24 ? 4 : span <= 60 ? 8 : span <= 120 ? 16 : 32;
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
      const yy = y(v);
      parts.push(`<line x1="${padL}" y1="${yy}" x2="${padL + plotW}" y2="${yy}" ` +
        `stroke="${c.grid}" stroke-width="1"/>`);
      parts.push(`<text x="${padL - 7}" y="${yy + 3.5}" fill="${c.ink2}" font-size="10" ` +
        `text-anchor="end" font-family="system-ui,sans-serif">${v}</text>`);
    }
    // Zero baseline, stronger than the grid.
    parts.push(`<line x1="${padL}" y1="${zeroY}" x2="${padL + plotW}" y2="${zeroY}" ` +
      `stroke="${c.ink2}" stroke-width="1.5"/>`);
    // Quota reference line, drawn per column: short months can carry their own
    // quota, so a single line across the chart would be a lie.
    const quotas = records.map((r) => r.quota);
    const uniformQuota = quotas.every((q) => q === quotas[0]);
    if (quotas.some((q) => q > 0)) {
      records.forEach((r, i) => {
        if (!(r.quota > 0)) return;
        const x0 = padL + i * colW + 4;
        const x1 = padL + (i + 1) * colW - 4;
        parts.push(`<line x1="${x0}" y1="${y(r.quota)}" x2="${x1}" y2="${y(r.quota)}" ` +
          `stroke="${c.ink}" stroke-width="2" stroke-dasharray="5 4" opacity="0.75">` +
          `<title>Quota for ${MONTH_NAMES[r.m - 1]}: ${r.quota}</title></line>`);
      });
      if (uniformQuota) {
        parts.push(`<text x="${padL + plotW + 6}" y="${y(quotas[0]) + 3.5}" fill="${c.ink}" ` +
          `font-size="10" font-family="system-ui,sans-serif">quota ${quotas[0]}</text>`);
      } else {
        // Mixed quotas: label each dash instead of the axis gutter.
        records.forEach((r, i) => {
          if (!(r.quota > 0)) return;
          parts.push(`<text x="${padL + i * colW + colW / 2}" y="${y(r.quota) - 4}" ` +
            `fill="${c.ink2}" font-size="9" text-anchor="middle" opacity="0.9" ` +
            `font-family="system-ui,sans-serif">${r.quota}</text>`);
        });
      }
    }

    const barW = Math.min(30, colW - 18);
    records.forEach((r, i) => {
      const cx = padL + i * colW + colW / 2;
      const x = cx - barW / 2;
      // Stack upward from zero: makeup, then applied, then surplus. A 2px gap
      // between segments keeps them legible without a stroke.
      let cursor = 0;
      const seg = (val, fill, label) => {
        if (!val) return;
        const yTop = y(cursor + val);
        const h = Math.max(1, y(cursor) - yTop - 2);
        parts.push(`<rect x="${x}" y="${yTop}" width="${barW}" height="${h}" ` +
          `fill="${fill}" rx="2"><title>${svgEsc(label)}</title></rect>`);
        cursor += val;
      };
      seg(r.q.makeup, c.makeup, `${r.student}: ${r.q.makeup} makeup topics paying off ` +
        `an opening balance of ${r.q.opening}`);
      seg(r.q.applied, c.applied, `${r.student}: ${r.q.applied} of ${r.quota} applied to ` +
        `${MONTH_NAMES[r.m - 1]}`);
      seg(r.q.surplus, c.surplus, `${r.student}: ${r.q.surplus} above the quota`);

      // The true total, labelled directly on every column -- including the zeros,
      // which are the months that matter most. This is also the relief rule,
      // since several fills sit below 3:1 on a light surface.
      parts.push(`<text x="${cx}" y="${y(Math.max(r.completed, 0)) - 7}" fill="${c.ink}" ` +
        `font-size="11" font-weight="600" text-anchor="middle" ` +
        `font-family="system-ui,sans-serif">${r.completed}</text>`);
      // Carried deficit, below the baseline.
      if (r.q.closing < 0) {
        const yb = y(r.q.closing);
        parts.push(`<rect x="${x + barW * 0.2}" y="${zeroY}" width="${barW * 0.6}" ` +
          `height="${Math.max(1, yb - zeroY)}" fill="${c.deficit}" rx="2">` +
          `<title>${svgEsc(`${r.student}: carrying ${r.q.closing} into the next month`)}` +
          `</title></rect>`);
        parts.push(`<text x="${cx}" y="${yb + 12}" fill="${c.deficit}" font-size="10" ` +
          `font-weight="600" text-anchor="middle" ` +
          `font-family="system-ui,sans-serif">${r.q.closing}</text>`);
      }
      parts.push(`<text x="${cx}" y="${padT + plotH + 16}" fill="${c.ink2}" ` +
        `font-size="10" text-anchor="middle" font-family="system-ui,sans-serif">` +
        `${MONTH_NAMES[r.m - 1].slice(0, 3)}</text>`);
      parts.push(`<text x="${cx}" y="${padT + plotH + 28}" fill="${c.ink2}" ` +
        `font-size="9" text-anchor="middle" font-family="system-ui,sans-serif">` +
        `${String(r.y).slice(2)}</text>`);
      // A month still running is marked on the axis, so the chart carries the
      // same caveat as the table rather than relying on the reader knowing.
      if (r.pending) {
        parts.push(`<text x="${cx}" y="${padT + plotH + 39}" fill="${c.ink2}" ` +
          `font-size="8" text-anchor="middle" font-style="italic" opacity="0.85" ` +
          `font-family="system-ui,sans-serif">${r.daysLeft}d left</text>`);
      }
    });

    // Legend: identity is never carried by colour alone.
    let lx = padL;
    const ly = H - 14;
    for (const [label, fill] of legend) {
      parts.push(`<rect x="${lx}" y="${ly - 8}" width="9" height="9" fill="${fill}" rx="2"/>`);
      parts.push(`<text x="${lx + 13}" y="${ly}" fill="${c.ink2}" font-size="10" ` +
        `font-family="system-ui,sans-serif">${svgEsc(label)}</text>`);
      lx += 24 + label.length * 6.2;
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" ` +
      `viewBox="0 0 ${W} ${H}" role="img" aria-label="${svgEsc(title + '. ' + (subtitle || ''))}">` +
      parts.join('') + '</svg>';
  }

  /** Ledger records grouped by student, for the chart's picker. */
  function ledgerByStudent(rows) {
    const p = prefs();
    const recs = ledgerRecords(rows, Number(p.monthlyQuota) || 0, p.carrySurplus,
      ledgerOverrides());
    const byStudent = new Map();
    for (const r of recs) {
      const k = `${r.classCode}|${r.student}`;
      if (!byStudent.has(k)) byStudent.set(k, []);
      byStudent.get(k).push(r);
    }
    return byStudent;
  }

  // ===========================================================================
  // Student report
  // ---------------------------------------------------------------------------
  // Everything about one student in one place: the chart, then the month-by-month
  // figures behind it. The table is also the chart's table view, which the
  // palette's relief rule requires on a light surface.
  // ===========================================================================
  const REPORT_COLS = ['Month', 'Did', 'Needs', 'Makeup', 'Counted', 'Short',
    'Over', 'Balance'];

  function reportRows(recs) {
    return recs.map((r) => [
      `${MONTH_NAMES[r.m - 1].slice(0, 3)} ${r.y}${r.pending ? ' *' : ''}`,
      r.completed, r.quota, r.q.makeup, r.q.applied, r.q.shortfall,
      r.q.surplus, r.q.closing,
    ]);
  }

  function closeStudentReport() {
    const m = document.getElementById('aleks-tnt-modal');
    if (m) m.remove();
    // Removing a listener that was never added is a no-op, so stepping from one
    // student to the next cannot stack duplicates.
    document.removeEventListener('keydown', reportKeydown, true);
    reportNav = { prev: null, next: null };
    reportOpenKey = null;
  }

  // Set by showStudentReport so the arrow keys and the header buttons agree.
  let reportNav = { prev: null, next: null };

  function reportKeydown(e) {
    if (e.key === 'Escape') { e.stopPropagation(); closeStudentReport(); return; }
    // Ignore the arrows while someone is typing in a field inside the modal.
    const t = e.target;
    if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
    if (e.key === 'ArrowLeft' && reportNav.prev) {
      e.preventDefault(); e.stopPropagation(); showStudentReport(reportNav.prev);
    } else if (e.key === 'ArrowRight' && reportNav.next) {
      e.preventDefault(); e.stopPropagation(); showStudentReport(reportNav.next);
    }
  }

  /**
   * PDF without a library: open a print window holding the chart and the table,
   * and let the browser's own "Save as PDF" do the rendering. Dependency-free,
   * and it prints what is on screen rather than a second re-implementation.
   */
  function printStudentReport(title, sub, svg, rows, fileName) {
    const w = window.open('', '_blank', 'width=900,height=700');
    if (!w) {
      log('The browser blocked the print window. Allow pop-ups for ALEKS.', 'err');
      return;
    }
    const esc = xmlEsc;
    const body = rows.map((r) => '<tr>' + r.map((v, i) =>
      `<td class="${i === 0 ? 'l' : ''}${i === 6 && Number(v) < 0 ? ' neg' : ''}">` +
      `${esc(v == null ? '' : v)}</td>`).join('') + '</tr>').join('');
    w.document.write(`<!doctype html><html><head><meta charset="utf-8">` +
      `<title>${esc(fileName)}</title><style>
      @page{margin:14mm}
      body{font:13px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;color:#191919;margin:0}
      h1{font-size:17px;margin:0 0 2px}
      .sub{color:#666;font-size:12px;margin-bottom:14px}
      svg{max-width:100%;height:auto;margin-bottom:16px}
      table{border-collapse:collapse;width:100%;font-size:12px}
      th,td{border-bottom:1px solid #e7e7e7;padding:5px 8px;text-align:right}
      th:first-child,td.l{text-align:left}
      thead th{background:#f4f4f4;color:#555;font-weight:600}
      td.neg{color:#dc3c3d;font-weight:600}
      .foot{margin-top:14px;color:#666;font-size:11px}
      @media print{.noprint{display:none}}
      .noprint{margin-bottom:14px}
      button{font:inherit;padding:6px 12px;margin-right:6px}
      </style></head><body>` +
      `<div class="noprint"><button onclick="window.print()">Save as PDF / Print</button>` +
      `<button onclick="window.close()">Close</button></div>` +
      `<h1>${esc(title)}</h1><div class="sub">${esc(sub)}</div>${svg}` +
      `<table><thead><tr>${REPORT_COLS.map((h) => `<th>${esc(h)}</th>`).join('')}` +
      `</tr></thead><tbody>${body}</tbody></table>` +
      `<div class="foot">Did is the true number of topics completed that month. ` +
      `Makeup paid off an earlier deficit, Counted applied to the month itself, ` +
      `and Balance is what carries forward. Generated ${esc(nowStamp())}.</div>` +
      `</body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => { try { w.print(); } catch (e) { /* user can click the button */ } }, 400);
    log(`Print window opened for ${fileName}. Choose "Save as PDF".`, 'ok');
  }

  /** key: "CLASSCODE|Student Name" */
  function showStudentReport(key) {
    const by = ledgerByStudent(rowsForScope(false));
    const recs = by.get(key);
    if (!recs || !recs.length) {
      // Reached on a redraw after the rows for this student were cleared, as
      // well as from a stale click. Either way the open report is now wrong.
      if (reportOpenKey === key) closeStudentReport();
      log('No monthly figures for that student yet.', 'warn');
      return;
    }
    closeStudentReport();
    reportOpenKey = key;
    const r0 = recs[0];
    const who = r0.student;
    const where = displayName(r0.classCode, r0.className) || r0.classCode;
    const closing = recs[recs.length - 1].q.closing;
    const total = recs.reduce((a, r) => a + (r.completed || 0), 0);
    const title = `${who} \u00b7 ${where}`;
    const open = recs.filter((r) => r.pending);
    const openNote = open.length
      ? ` ${MONTH_NAMES[open[0].m - 1]} is still running \u2014 ` +
        `${open[0].daysLeft} day${open[0].daysLeft === 1 ? '' : 's'} left` +
        (open[0].q.shortfall > 0
          ? `, ${open[0].q.shortfall} topic${open[0].q.shortfall === 1 ? '' : 's'} ` +
            'still needed to clear it.'
          : ', already met.')
      : '';
    const sub = `${total} topics across ${recs.length} month(s), quota ${r0.quota}. ` +
      (closing < 0 ? `${closing} as things stand.` : 'Up to date.') + openNote;
    const svg = buildChartSvg(recs, title, sub);

    // Step through students in the same order the panel's dropdown lists them.
    const keys = Array.from(by.keys()).sort();
    const at = keys.indexOf(key);
    const prevKey = keys.length > 1 ? keys[(at - 1 + keys.length) % keys.length] : null;
    const nextKey = keys.length > 1 ? keys[(at + 1) % keys.length] : null;
    reportNav = { prev: prevKey, next: nextKey };

    const nameOf = (k) => {
      const rr = by.get(k);
      return rr && rr.length ? rr[0].student : '';
    };

    const card = el('div', { class: 'tnt-modal-card', role: 'dialog', 'aria-modal': 'true',
      'aria-label': `Report for ${title}` });
    const nav = el('div', { class: 'tnt-modal-nav' }, [
      el('button', { class: 'tnt-navbtn', text: '\u2039', disabled: !prevKey ? 'disabled' : null,
        title: prevKey ? `Previous: ${nameOf(prevKey)}  (left arrow)` : 'Only one student',
        'aria-label': 'Previous student',
        onclick: () => prevKey && showStudentReport(prevKey) }),
      el('span', { class: 'tnt-modal-count',
        text: keys.length > 1 ? `${at + 1} of ${keys.length}` : '1 of 1' }),
      el('button', { class: 'tnt-navbtn', text: '\u203a', disabled: !nextKey ? 'disabled' : null,
        title: nextKey ? `Next: ${nameOf(nextKey)}  (right arrow)` : 'Only one student',
        'aria-label': 'Next student',
        onclick: () => nextKey && showStudentReport(nextKey) }),
      el('button', { class: 'tnt-x', text: '\u00d7', 'aria-label': 'Close',
        onclick: closeStudentReport }),
    ]);
    const head = el('div', { class: 'tnt-modal-head' }, [
      el('div', {}, [
        el('div', { class: 'tnt-modal-title', text: title }),
        el('div', { class: 'tnt-modal-sub', text: sub }),
      ]),
      nav,
    ]);
    card.appendChild(head);

    const chartHost = el('div', { class: 'tnt-chart-host' });
    chartHost.innerHTML = svg;  // markup we just built ourselves, not page content
    card.appendChild(chartHost);

    const tbl = el('table', { class: 'tnt-table' });
    const thead = el('thead');
    const hr = el('tr');
    REPORT_COLS.forEach((h) => hr.appendChild(el('th', { text: h })));
    thead.appendChild(hr);
    tbl.appendChild(thead);
    const tb = el('tbody');
    reportRows(recs).forEach((row, i) => {
      const tr = el('tr');
      row.forEach((v, c) => {
        const td = el('td', { text: v == null ? '' : String(v) });
        if (c === 7 && Number(v) < 0) td.className = 'tnt-neg';
        if (c === 1) td.className = 'tnt-strong';
        if (c === 0 && String(v).endsWith('*')) td.className = 'tnt-pending-month';
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    tbl.appendChild(tb);
    card.appendChild(el('div', { class: 'tnt-modal-scroll' }, [tbl]));
    card.appendChild(el('div', { class: 'tnt-note',
      text: 'Did is the true number completed that month; Needs is what that month ' +
            'required. Makeup paid off an earlier deficit, Counted applied to the ' +
            'month itself, and Balance is where they stand if the month ended ' +
            'today. A month marked * is still running \u2014 its Short is how many ' +
            'topics are still outstanding, and there is time left to close it.' }));

    // Filenames carry initials, never the student's name.
    const ini = initialsOf(who);
    const nameFor = (ext) => exportName(where, 'Report', ini, ext);
    card.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn', text: 'PDF',
        onclick: () => printStudentReport(title, sub, svg, reportRows(recs), nameFor('pdf')) }),
      el('button', { class: 'tnt-btn sec', text: 'SVG',
        onclick: () => {
          const fn = nameFor('svg');
          if (!deliverBytes(bytesOf('<?xml version="1.0" encoding="UTF-8"?>\n' + svg),
            fn, 'image/svg+xml')) showCsvBox(svg, fn, false);
        } }),
      el('button', { class: 'tnt-btn sec', text: 'CSV',
        onclick: () => deliverCsv(matrixToCsv([['Student', 'Class'].concat(REPORT_COLS)]
          .concat(reportRows(recs).map((row) => [who, where].concat(row)))),
        nameFor('csv')) }),
      el('button', { class: 'tnt-btn sec', text: 'Close', onclick: closeStudentReport }),
    ]));
    card.appendChild(el('div', { class: 'tnt-note',
      text: `Downloads are named ${nameFor('…')} — initials only, never the name.` }));

    const overlay = el('div', { class: 'tnt-modal', id: 'aleks-tnt-modal',
      'data-theme': prefs().theme || 'auto',
      onclick: (e) => { if (e.target === overlay) closeStudentReport(); } }, [card]);
    document.body.appendChild(overlay);
    document.addEventListener('keydown', reportKeydown, true);
    // So the panel and the modal never disagree about who is selected.
    const sel = document.getElementById('tnt-chart-student');
    if (sel && sel.value !== key) {
      const has = Array.prototype.some.call(sel.options, (o) => o.value === key);
      if (has) sel.value = key;
    }
    const x = card.querySelector('.tnt-x');
    if (x) x.focus();
  }

  // ===========================================================================
  // UI
  // ---------------------------------------------------------------------------
  // Colours come from CSS variables keyed off data-theme, so Auto / Light / Dark
  // is a real choice. Auto defers to prefers-color-scheme.
  // ===========================================================================
  const CSS = `
#aleks-tnt-panel,.tnt-modal{
 --bg:#ffffff; --fg:#1f2626; --muted:#44514f; --line:#c7d0d0; --line-soft:#dde3e3;
 --accent:#0b6e6e; --accent-fg:#ffffff; --sunken:#f6f8f8; --status:#f1f6f6;
 --ok:#0a6b3d; --warn:#8a5a00; --err:#a11111; --shadow:rgba(0,0,0,.18)}
#aleks-tnt-panel{
 position:fixed;right:12px;bottom:12px;width:378px;max-height:84vh;display:flex;
 flex-direction:column;z-index:2147483000;background:var(--bg);color:var(--fg);
 border:1px solid var(--line);border-radius:10px;box-shadow:0 6px 24px var(--shadow);
 font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
#aleks-tnt-panel[data-theme="dark"],.tnt-modal[data-theme="dark"]{
 --bg:#182020; --fg:#e6eceb; --muted:#9fb0ae; --line:#2e3a3a; --line-soft:#2e3a3a;
 --accent:#0e8c8c; --accent-fg:#ffffff; --sunken:#101616; --status:#101616;
 --ok:#4cc38a; --warn:#e0a33a; --err:#ff8a8a; --shadow:rgba(0,0,0,.5)}
@media (prefers-color-scheme:dark){
 #aleks-tnt-panel[data-theme="auto"],.tnt-modal[data-theme="auto"]{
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
#aleks-tnt-panel .tnt-progress{margin:0 0 8px}
#aleks-tnt-panel .tnt-progress-track{height:8px;background:var(--sunken);
 border:1px solid var(--line-soft);border-radius:999px;overflow:hidden}
#aleks-tnt-panel .tnt-progress-fill{height:100%;width:0;background:var(--accent);
 border-radius:999px;transition:width .25s ease}
#aleks-tnt-panel .tnt-progress-fill.tnt-ok-fill{background:var(--ok)}
#aleks-tnt-panel .tnt-progress-fill.tnt-err-fill{background:var(--err)}
#aleks-tnt-panel .tnt-progress-text{font-size:11px;color:var(--muted);margin-top:3px}
#aleks-tnt-panel .tnt-chart-host{overflow:auto;max-width:100%;margin:6px 0;
 border:1px solid var(--line-soft);border-radius:6px;background:var(--surface-chart,transparent)}
#aleks-tnt-panel .tnt-chart-host svg{display:block}
#aleks-tnt-panel .tnt-sub{font-size:12px;font-weight:600;margin:10px 0 2px}
#aleks-tnt-panel .tnt-quota-grid{display:grid;grid-template-columns:repeat(3,1fr);
 gap:3px 6px;margin:6px 0}
#aleks-tnt-panel .tnt-quota-row{display:flex;align-items:center;gap:4px;margin:0;
 font-size:12px}
#aleks-tnt-panel .tnt-quota-row.tnt-off .tnt-quota-m{text-decoration:line-through;
 opacity:.55}
#aleks-tnt-panel .tnt-quota-m{width:26px;color:var(--muted)}
#aleks-tnt-panel input.tnt-quota-num{width:100%;min-width:0;font:inherit;font-size:12px;
 padding:2px 4px;border:1px solid var(--line);border-radius:4px;background:var(--bg);
 color:var(--fg)}
#aleks-tnt-panel input.tnt-quota-num:disabled{opacity:.45}
#aleks-tnt-panel .tnt-class-list{max-height:170px;overflow:auto;margin:6px 0;
 border:1px solid var(--line-soft);border-radius:6px}
#aleks-tnt-panel .tnt-class-row{display:flex;align-items:center;gap:7px;padding:4px 8px;
 border-bottom:1px solid var(--line-soft);cursor:pointer;margin:0}
#aleks-tnt-panel .tnt-class-row:last-child{border-bottom:0}
#aleks-tnt-panel .tnt-class-row:hover{background:var(--sunken)}
#aleks-tnt-panel .tnt-class-name{font-size:12px;font-weight:600}
#aleks-tnt-panel .tnt-class-name-in{flex:1 1 auto;min-width:0;font-size:12px;
 font-weight:600;padding:2px 5px;border:1px solid transparent;border-radius:4px;
 background:transparent;color:var(--fg)}
#aleks-tnt-panel .tnt-class-name-in::placeholder{font-weight:400;color:var(--muted)}
#aleks-tnt-panel .tnt-class-name-in:hover{border-color:var(--line)}
#aleks-tnt-panel .tnt-class-name-in:focus{border-color:var(--accent);
 background:var(--bg);outline:none}
#aleks-tnt-panel .tnt-class-meta{font-size:11px;color:var(--muted);margin-left:auto;
 white-space:nowrap}
#aleks-tnt-panel .tnt-preview-table tr.tnt-clickable{cursor:pointer}
#aleks-tnt-panel .tnt-preview-table tr.tnt-clickable:hover td{background:var(--sunken)}
.tnt-modal{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.45);
 display:flex;align-items:center;justify-content:center;padding:20px;
 font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.tnt-modal .tnt-modal-card{background:var(--bg,#fff);color:var(--fg,#1f2626);
 border:1px solid var(--line);
 border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.35);max-width:min(860px,96vw);
 max-height:92vh;overflow:auto;padding:14px 16px}
.tnt-modal .tnt-modal-head{display:flex;align-items:flex-start;gap:12px;
 justify-content:space-between;margin-bottom:10px}
.tnt-modal .tnt-modal-title{font-size:15px;font-weight:600}
.tnt-modal .tnt-modal-sub{font-size:12px;color:var(--muted);margin-top:2px}
.tnt-modal .tnt-x{background:none;border:0;color:var(--muted);font-size:22px;
 line-height:1;cursor:pointer;padding:0 4px}
.tnt-modal .tnt-x:hover{color:var(--fg)}
.tnt-modal .tnt-modal-nav{display:flex;align-items:center;gap:4px;flex:none}
.tnt-modal .tnt-navbtn{background:none;border:1px solid var(--line);color:var(--fg);
 font-size:17px;line-height:1;cursor:pointer;padding:2px 9px;border-radius:6px}
.tnt-modal .tnt-navbtn:hover:not(:disabled){background:var(--sunken)}
.tnt-modal .tnt-navbtn:disabled{opacity:.35;cursor:default}
.tnt-modal .tnt-modal-count{font-size:11px;color:var(--muted);min-width:52px;
 text-align:center;white-space:nowrap}
.tnt-modal .tnt-chart-host{overflow:auto;border:1px solid var(--line-soft);
 border-radius:6px;margin:8px 0}
.tnt-modal .tnt-chart-host svg{display:block}
.tnt-modal .tnt-modal-scroll{overflow:auto;max-height:40vh;border:1px solid var(--line-soft);
 border-radius:6px;margin:8px 0}
.tnt-modal table.tnt-table{border-collapse:collapse;width:100%;font-size:12px}
.tnt-modal table.tnt-table th,.tnt-modal table.tnt-table td{padding:5px 9px;
 border-bottom:1px solid var(--line-soft);text-align:right;white-space:nowrap}
.tnt-modal table.tnt-table th:first-child,.tnt-modal table.tnt-table td:first-child{
 text-align:left;position:sticky;left:0;background:var(--bg)}
.tnt-modal table.tnt-table thead th{position:sticky;top:0;background:var(--sunken);
 color:var(--muted);font-weight:600}
.tnt-modal td.tnt-neg{color:var(--err);font-weight:600}
.tnt-modal td.tnt-pending{color:var(--muted);font-style:italic}
.tnt-modal td.tnt-pending-month{font-style:italic}
.tnt-modal td.tnt-strong{font-weight:600}
.tnt-modal .tnt-note{font-size:11px;color:var(--muted);margin:6px 0}
.tnt-modal .tnt-export-row{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.tnt-modal .tnt-btn{font:inherit;font-size:12px;padding:5px 10px;border-radius:6px;
 border:1px solid var(--accent);background:var(--accent);color:#fff;cursor:pointer}
.tnt-modal .tnt-btn.sec{background:transparent;color:var(--fg);border-color:var(--line)}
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
      // null / undefined / false means "leave the attribute off". Without this,
      // disabled: null would set disabled="null", and any value disables.
      else if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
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
    body.appendChild(el('div', { class: 'tnt-progress', id: 'aleks-tnt-progress' }, [
      el('div', { class: 'tnt-progress-track' }, [
        el('div', { class: 'tnt-progress-fill', id: 'aleks-tnt-progress-fill' }),
      ]),
      el('div', { class: 'tnt-progress-text', id: 'aleks-tnt-progress-text' }),
    ]));

    // --- class ----------------------------------------------------------------
    // Everything about WHICH classes and what they are called lives here. The Run
    // section below is only for starting and stopping, so a rename never means
    // hunting through the section you press Scrape in.
    const fsC = section('class', 'Class', false);
    const codeIn = el('input', { type: 'text', id: 'aleks-tnt-code', readonly: 'readonly',
      tabindex: '-1', placeholder: 'not detected' });

    const refreshClassFields = () => {
      const code = detectClassCode();
      codeIn.value = code || '';
      const note = document.getElementById('tnt-alias-note');
      if (note) {
        const real = detectClassName();
        note.textContent = code
          ? `Open now: ${displayName(code, real) || code}` +
            (aliasFor(code) && real ? ` (ALEKS calls it \u201c${real}\u201d).` : '.')
          : 'No class code found on this page, so this class cannot be named yet.';
      }
    };

    fsC.appendChild(el('label', { text: 'Class code (detected)' }, [codeIn]));
    fsC.appendChild(el('div', { class: 'tnt-note', id: 'tnt-alias-note' }));
    fsC.appendChild(el('div', { class: 'tnt-note',
      text: 'Read-only. The code is the storage key \u2014 two sections can share a ' +
            'name, so a typo here would merge their data.' }));
    fsC.appendChild(el('button', { class: 'tnt-btn sec', text: 'Re-detect',
      onclick: () => { refreshClassFields(); renderStatus(); } }));

    // Classes are read from the breadcrumb droplist. Several sections share the
    // name "Algebra 1B", so each is labelled with its code and student count.
    const classHost = el('div', { class: 'tnt-class-list', id: 'tnt-class-list' });
    // Seeded from storage so the list, and the names on it, are there the moment
    // the panel opens. Re-detecting is for picking up a class you have just been
    // given, not for seeing a name you typed a second ago.
    let foundClasses = (prefs().knownClasses || []).slice();

    const prettyCode = (key) => (key.length > 5
      ? `${key.slice(0, key.length - 5)}-${key.slice(-5)}`.toUpperCase()
      : key.toUpperCase());

    const renderClasses = () => {
      // A redraw can land while a name is being typed -- during a scrape, say.
      // Remember where the caret was and put it back, or the row would blank
      // itself mid-word.
      const act = document.activeElement;
      const hadFocus = act && act.dataset && act.dataset.aliasFor
        ? { code: act.dataset.aliasFor, at: act.selectionStart } : null;

      classHost.textContent = '';
      if (!foundClasses.length) {
        classHost.appendChild(el('div', { class: 'tnt-note',
          text: 'Press Find classes to read the list from the breadcrumb.' }));
        return;
      }
      const chosen = new Set(prefs().classKeys || []);
      for (const c of foundClasses) {
        const code = prettyCode(c.key);
        const row = el('div', { class: 'tnt-class-row' });

        const cb = el('input', { type: 'checkbox', value: c.key,
          title: `Include ${code} in the next run` });
        cb.checked = chosen.has(c.key);
        cb.onchange = () => {
          const next = new Set(prefs().classKeys || []);
          if (cb.checked) next.add(c.key); else next.delete(c.key);
          setPrefs({ classKeys: Array.from(next) });
          renderStatus();
        };
        row.appendChild(cb);

        // Any class can be named from here. Opening each one in turn just to
        // rename it was busywork: the breadcrumb already lists them all.
        const nameIn = el('input', { type: 'text', class: 'tnt-class-name-in',
          'data-alias-for': code, value: aliasFor(code),
          placeholder: c.name || '(unnamed)',
          title: `Name for ${code}. Blank uses what ALEKS calls it.` });
        nameIn.onchange = () => {
          const label = nameIn.value.trim();
          setAlias(code, label);          // redraws everything, this row included
          log(label ? `${code} labelled \u201c${label}\u201d.`
                    : `Alias cleared for ${code}.`);
        };
        // Enter commits without leaving the field.
        nameIn.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); nameIn.blur(); } };
        row.appendChild(nameIn);

        row.appendChild(el('span', { class: 'tnt-class-meta',
          text: `${code}${c.students != null ? ` \u00b7 ${c.students} students` : ''}` +
            `${c.selected ? ' \u00b7 open now' : ''}` }));
        classHost.appendChild(row);
      }

      if (hadFocus) {
        const back = classHost.querySelector(`[data-alias-for="${hadFocus.code}"]`);
        if (back) {
          back.focus();
          try { back.setSelectionRange(hadFocus.at, hadFocus.at); } catch (e) { /* ignore */ }
        }
      }
    };

    const findClasses = async () => {
      try {
        log('Reading the class list\u2026');
        foundClasses = await listClasses();
        await closeClassList();
        // Kept so the list, and your names for it, survive a page reload.
        setPrefs({ knownClasses: foundClasses.map((c) => ({
          key: c.key, name: c.name, students: c.students })) });
        if (!foundClasses.length) {
          log('No classes found in the breadcrumb dropdown.', 'warn');
        } else {
          log(`Found ${foundClasses.length} class${foundClasses.length === 1 ? '' : 'es'}.`, 'ok');
        }
        renderClasses();
      } catch (e) {
        log(`Could not read the class list: ${e.message}`, 'err');
      }
    };

    fsC.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn sec', text: 'Find classes', onclick: findClasses }),
      el('button', { class: 'tnt-btn sec', text: 'Select all',
        onclick: () => {
          setPrefs({ classKeys: foundClasses.map((c) => c.key) });
          renderClasses(); renderStatus();
        } }),
      el('button', { class: 'tnt-btn sec', text: 'Select none',
        onclick: () => { setPrefs({ classKeys: [] }); renderClasses(); renderStatus(); } }),
    ]));
    fsC.appendChild(classHost);
    renderClasses();
    fsC.appendChild(el('div', { class: 'tnt-note',
      text: 'Type a name on any row to label that class \u2014 you do not have to open ' +
            'it first. Names are stored per class code and applied when you export, ' +
            'so renaming also relabels rows you scraped earlier. Clear a name to ' +
            'fall back to what ALEKS calls it. Tick the classes you want Scrape ' +
            'selected to walk through.' }));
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

    // Export scope, declared ahead of the sections that use it: it governs the
    // student report and every export action alike.
    const scopeIsClass = () => prefs().exportScope === 'class';
    const scopeRows = () => rowsForScope(scopeIsClass());
    const scopeLabel = () => (scopeIsClass()
      ? (displayName(detectClassCode(), detectClassName()) || classId())
      : 'All classes');
    const scopeTag = () => (scopeIsClass() ? scopeLabel() : 'All-Classes');

    // --- gradebook ------------------------------------------------------------
    const fsQ = section('gradebook', 'Gradebook', false);
    const quotaIn = el('input', { type: 'text', inputmode: 'numeric' });
    quotaIn.value = String(p.monthlyQuota);
    quotaIn.onchange = () => {
      const v = Number(quotaIn.value);
      if (!Number.isFinite(v) || v < 0) { quotaIn.value = String(prefs().monthlyQuota); return; }
      setPrefs({ monthlyQuota: v });
      log(`Monthly quota set to ${v} topics.`);
      renderQuotaGrid();   // the per-month placeholders show the base
      renderStatus();
    };
    fsQ.appendChild(el('label', { text: 'Topics required per month' }, [quotaIn]));
    fsQ.appendChild(el('div', { class: 'tnt-note',
      text: 'A shortfall carries forward: next month\u2019s topics pay off the debt ' +
            'before counting toward that month, so 24 then 32 gives 8 makeup + ' +
            '24 applied and the balance stays at \u22128.' }));

    // Every month is listed with its own switch and number. Nothing is assumed
    // about which months are short -- the app has no opinion, the teacher sets
    // each one.
    const monthGridHost = el('div', { class: 'tnt-quota-grid', id: 'tnt-quota-grid' });

    const writeRule = (m, patch) => {
      const all = Object.assign({}, prefs().monthRules || {});
      all[m] = Object.assign({ on: true, quota: null }, all[m] || {}, patch);
      setPrefs({ monthRules: all });
    };

    const renderQuotaGrid = () => {
      monthGridHost.textContent = '';
      const base = Number(prefs().monthlyQuota) || 0;
      const rules = monthRules();
      for (const m of SCHOOL_MONTHS) {
        const r = rules[m];
        const on = el('input', { type: 'checkbox', 'aria-label':
          `Count ${MONTH_NAMES[m - 1]}` });
        on.checked = r.on;
        const num = el('input', { type: 'number', min: '0', max: '999',
          class: 'tnt-quota-num', placeholder: String(base),
          'aria-label': `Topics required in ${MONTH_NAMES[m - 1]}` });
        num.value = r.quota == null ? '' : String(r.quota);
        num.disabled = !r.on;
        on.onchange = () => {
          writeRule(m, { on: on.checked });
          num.disabled = !on.checked;
          renderQuotaGrid();
          log(`${MONTH_NAMES[m - 1]} ${on.checked ? 'counted' : 'not counted'}.`, 'ok');
        };
        num.onchange = () => {
          const v = num.value.trim();
          writeRule(m, { quota: v === '' ? null : Math.max(0, Number(v) || 0) });
          log(v === '' ? `${MONTH_NAMES[m - 1]} uses the base quota (${base}).`
            : `${MONTH_NAMES[m - 1]} requires ${Math.max(0, Number(v) || 0)}.`, 'ok');
          renderQuotaGrid();
        };
        const row = el('label', { class: 'tnt-quota-row' + (r.on ? '' : ' tnt-off') }, [on]);
        row.appendChild(el('span', { class: 'tnt-quota-m',
          text: MONTH_NAMES[m - 1].slice(0, 3) }));
        row.appendChild(num);
        monthGridHost.appendChild(row);
      }
    };

    fsQ.appendChild(el('div', { class: 'tnt-sub', text: 'Required topics, month by month' }));
    fsQ.appendChild(el('div', { class: 'tnt-note',
      text: 'Each month, your call. Untick a month to leave it out of the ledger ' +
            'entirely \u2014 no requirement, no effect on the balance. Leave a ' +
            'number blank to use the quota above, or type one for that month. ' +
            'A month set to 0 requires nothing, but work done in it still pays ' +
            'off an earlier deficit.' }));
    fsQ.appendChild(monthGridHost);
    fsQ.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn sec', text: 'Count every month',
        onclick: () => { setPrefs({ monthRules: {} }); renderQuotaGrid(); renderStatus();
          log('Every month counted, all at the base quota.', 'ok'); } }),
    ]));
    renderQuotaGrid();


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


    fsR.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn', id: 'tnt-start', text: 'Scrape this class',
        onclick: () => startRun(null) }),
      el('button', { class: 'tnt-btn', text: 'Scrape selected',
        onclick: () => {
          const chosen = new Set(prefs().classKeys || []);
          const list = foundClasses.filter((c) => chosen.has(c.key));
          if (!list.length) {
            log('No classes ticked. Press Find classes, then tick some.', 'warn');
            return;
          }
          startRun(list);
        } }),
      el('button', { class: 'tnt-btn warn', id: 'tnt-stop', text: 'Stop', onclick: stopRun }),
    ]));
    // A scrape merges into what is stored, which is right when you are adding a
    // month and wrong when you are redoing one. This empties the rows and leaves
    // every setting -- quota, months, breakdown, class names -- untouched.
    fsR.appendChild(el('button', { class: 'tnt-btn warn', text: 'Start fresh',
      onclick: () => {
        const n = allRows().length;
        if (!n) { log('Nothing stored, so there is nothing to clear.'); return; }
        if (!window.confirm(
          `Delete all ${n} stored row(s)?\n\nYour quota, months, breakdown, export ` +
          'settings and class names are kept. Only the scraped data goes.')) return;
        store.set(KEY_DATA, []);
        setState({ active: false, done: false, error: null, jobs: [], jobIndex: 0 });
        const prev = document.getElementById('aleks-tnt-preview');
        if (prev) prev.textContent = '';
        refreshUi();
        renderStatus();
        log(`Cleared ${n} row(s). Settings kept \u2014 ready for a clean run.`, 'warn');
      } }));
    fsR.appendChild(el('div', { class: 'tnt-note',
      text: 'Scraping adds to what is already stored and overwrites a period it ' +
            'reads again. Press Start fresh first if you want the run to be the ' +
            'only data.' }));
    fsR.appendChild(el('div', { class: 'tnt-note',
      text: 'Scrape selected switches class for you through the breadcrumb and ' +
            'waits for each to load before reading the table. Leave the tab open ' +
            'while it runs; if the page reloads, it resumes where it stopped.' }));
    body.appendChild(fsR);

    // --- student report -------------------------------------------------------
    const fsV = section('report', 'Student report', false);
    const studentSel = el('select', { id: 'tnt-chart-student' });

    const fillStudents = () => {
      const by = ledgerByStudent(scopeRows());
      const keys = Array.from(by.keys()).sort();
      const prev = studentSel.value;
      studentSel.textContent = '';
      if (!keys.length) {
        studentSel.appendChild(el('option', { value: '', text: 'Nothing scraped yet' }));
        return by;
      }
      for (const k of keys) {
        const r0 = by.get(k)[0];
        studentSel.appendChild(el('option', { value: k,
          text: `${r0.student} \u00b7 ${displayName(r0.classCode, r0.className) || r0.classCode}` }));
      }
      if (keys.indexOf(prev) >= 0) studentSel.value = prev;
      return by;
    };

    // Picking a student opens the report straight away; no second click.
    studentSel.onchange = () => { if (studentSel.value) showStudentReport(studentSel.value); };
    fsV.appendChild(el('label', { text: 'Student' }, [studentSel]));
    fsV.appendChild(el('div', { class: 'tnt-note',
      text: 'Opens the chart and the month-by-month figures \u2014 true topics done, ' +
            'what was makeup, and the running balance. Clicking a student in the ' +
            'export preview opens the same report.' }));
    fsV.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn', text: 'Open report',
        onclick: () => {
          fillStudents();
          if (studentSel.value) showStudentReport(studentSel.value);
          else log('Scrape some months first.', 'warn');
        } }),
      el('button', { class: 'tnt-btn sec', text: 'Refresh list', onclick: fillStudents }),
    ]));
    body.appendChild(fsV);
    fillStudents();

    // --- export ---------------------------------------------------------------
    // One scope, one set of actions. The pivot used to be a separate row with
    // its own download that always ran over ALL classes regardless of the row
    // clicked above it -- which made the pivot and the per-class file disagree.
    // Scope now governs every view and every download here.
    const fsE = section('export', 'Export', false, { id: 'aleks-tnt-export' });
    fsE.appendChild(el('div', { id: 'tnt-data-note', class: 'tnt-note' }));


    const pivotRow = el('div', { class: 'tnt-row', id: 'tnt-pivot-opts' }, [
      el('label', { text: 'Pivot by' }, [
        select(GRANS.map((g) => [g, g]), p.pivotGran,
          (e) => { setPrefs({ pivotGran: e.target.value }); }),
      ]),
      el('label', { text: 'Value' }, [
        select([['learned', 'Topics learned'], ['attempted', 'Topics attempted'],
          ['combined', 'Learned / attempted'], ['minutes', 'Minutes']], p.pivotMetric,
        (e) => { setPrefs({ pivotMetric: e.target.value }); }),
      ]),
    ]);

    // What each view is FOR, so the choice is obvious without opening them all.
    const VIEW_NOTES = {
      summary: 'One line per student: totals, final balance, and a column per ' +
        'month. The overview — start here.',
      monthly: 'One line per student per month, with the working: makeup, what ' +
        'counted, what is short, the balance. Use it to explain a number.',
      pivot: 'Students down, periods across, for one granularity and one ' +
        'measure. The only view that shows weeks or days.',
      rows: 'The raw scrape: one line per student per period, times included, ' +
        'nothing calculated. Use it for your own formulas.',
    };

    const renderViewNote = () => {
      const n = document.getElementById('tnt-view-note');
      if (n) n.textContent = VIEW_NOTES[prefs().exportView] || '';
    };

    const syncView = () => {
      pivotRow.style.display = prefs().exportView === 'pivot' ? '' : 'none';
    };

    /** The matrix for whatever view is selected, over the selected scope. */
    const viewMatrix = () => {
      const q = prefs();
      const rows = scopeRows();
      if (!rows.length) return { m: null, title: scopeLabel(), rows };
      if (q.exportView === 'summary' || q.exportView === 'monthly') {
        const led = ledgerRecords(rows, Number(q.monthlyQuota) || 0, q.carrySurplus,
          ledgerOverrides());
        if (q.exportView === 'summary') {
          return { m: studentSummaryMatrix(led),
            title: `${scopeLabel()} \u00b7 one row per student`, rows, item: 'Summary' };
        }
        return { m: monthlyMatrix(led),
          title: `${scopeLabel()} \u00b7 monthly detail`, rows, item: 'Monthly-Detail' };
      }
      if (q.exportView === 'pivot') {
        return { m: pivotMatrix(rows, q.pivotGran, q.pivotMetric),
          title: `${scopeLabel()} \u00b7 pivot \u00b7 ${q.pivotGran} \u00b7 ${q.pivotMetric}`,
          rows, item: `Pivot-${q.pivotGran}-${q.pivotMetric}` };
      }
      return { m: combinedMatrix(rows), title: `${scopeLabel()} \u00b7 every record`,
        rows, item: 'Every-Record' };
    };

    fsE.appendChild(el('div', { class: 'tnt-row' }, [
      el('label', { text: 'Scope' }, [
        select([['all', 'All classes'], ['class', 'This class only']], p.exportScope,
          (e) => { setPrefs({ exportScope: e.target.value }); renderStatus(); }),
      ]),
    ]));
    fsE.appendChild(el('div', { class: 'tnt-note',
      text: 'Scope governs everything below.' }));

    // The workbook and the single-view controls are separated on purpose. The
    // View dropdown used to sit beside the XLSX button, which implied it
    // changed what the workbook contained. It never did: the workbook always
    // carries every view, one tab each.
    fsE.appendChild(el('div', { class: 'tnt-sub', text: 'Everything, as a workbook' }));
    fsE.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn', text: 'Download XLSX',
        onclick: () => {
          const rows = scopeRows();
          if (!rows.length) { log('Nothing scraped for this scope yet.', 'warn'); return; }
          deliverBytes(buildXlsx(buildWorkbook(rows)),
            exportName(scopeTag(), 'Workbook', null, 'xlsx'),
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        } }),
    ]));
    fsE.appendChild(el('div', { class: 'tnt-note',
      text: 'One tab each: Info, Summary by student, Monthly detail, a pivot per ' +
            'granularity scraped, Marking periods, and Every record. The View ' +
            'picker below does not change this \u2014 the workbook always has the lot.' }));

    fsE.appendChild(el('div', { class: 'tnt-sub', text: 'One view at a time' }));
    fsE.appendChild(el('div', { class: 'tnt-row' }, [
      el('label', { text: 'View' }, [
        select([['summary', 'One row per student'], ['monthly', 'Monthly detail'],
          ['pivot', 'Pivot'], ['rows', 'Every record']], p.exportView,
        (e) => { setPrefs({ exportView: e.target.value }); syncView(); renderViewNote(); }),
      ]),
    ]));
    fsE.appendChild(pivotRow);
    fsE.appendChild(el('div', { class: 'tnt-note', id: 'tnt-view-note' }));
    fsE.appendChild(el('div', { class: 'tnt-export-row' }, [
      el('button', { class: 'tnt-btn sec', text: 'Preview',
        onclick: () => {
          const v = viewMatrix();
          if (!v.m) { log('Nothing scraped for this scope yet.', 'warn'); return; }
          showPreview(v.m, v.title, v.rows);
        } }),
      el('button', { class: 'tnt-btn sec', text: 'CSV of this view',
        onclick: () => {
          const v = viewMatrix();
          if (!v.m) { log('Nothing scraped for this scope yet.', 'warn'); return; }
          deliverCsv(matrixToCsv(v.m),
            exportName(scopeTag(), v.item || prefs().exportView, null, 'csv'));
        } }),
    ]));

    fsE.appendChild(el('div', { id: 'aleks-tnt-preview' }));
    body.appendChild(fsE);
    syncView();
    renderViewNote();

    // From here on, setAlias() and a finished scrape redraw all of this.
    onUiRefresh(refreshClassFields);
    onUiRefresh(renderClasses);
    onUiRefresh(renderStatus);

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

    renderProgress();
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

  /**
   * Progress bar. Jobs are the unit, since each is one table load; the estimate
   * is the mean time per finished job, which settles after the first couple.
   */
  function renderProgress() {
    const wrap = document.getElementById('aleks-tnt-progress');
    const fill = document.getElementById('aleks-tnt-progress-fill');
    const text = document.getElementById('aleks-tnt-progress-text');
    if (!wrap || !fill || !text) return;
    const st = getState();
    const total = (st.jobs || []).length;
    if (!total || (!st.active && !st.done && !st.error)) {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = '';
    const done = Math.min(st.jobIndex || 0, total);
    const pct = Math.round((done / total) * 100);
    fill.style.width = pct + '%';
    fill.className = 'tnt-progress-fill' +
      (st.error ? ' tnt-err-fill' : (!st.active && done >= total) ? ' tnt-ok-fill' : '');
    wrap.setAttribute('role', 'progressbar');
    wrap.setAttribute('aria-valuemin', '0');
    wrap.setAttribute('aria-valuemax', String(total));
    wrap.setAttribute('aria-valuenow', String(done));

    const bits = [`${done} of ${total} done`, `${pct}%`];
    if (st.active) {
      bits.push(`${total - done} left`);
      if (st.startedAt && done > 0) {
        const per = (Date.now() - st.startedAt) / done;
        const left = Math.round((per * (total - done)) / 1000);
        bits.push(left >= 90 ? `~${Math.round(left / 60)} min remaining`
          : `~${left}s remaining`);
      }
      const cur = (st.jobs || [])[done];
      if (cur) bits.push(`now: ${cur.gran}`);
    } else if (st.error) bits.push('stopped');
    else if (done >= total) bits.push('complete');
    text.textContent = bits.join(' \u00b7 ');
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
    // The job counters are persisted so a run survives a reload. An ALREADY
    // FINISHED run has nothing to resume, so on a fresh page its counters are
    // only history -- and the progress bar was reading them, which is why it
    // greeted you with "3 of 3 done" before you had run anything. Retire them.
    // A run still marked active is left alone: bootstrap() resumes that.
    if (fresh) {
      const st0 = getState();
      if (!st0.active && (st0.done || st0.error || (st0.jobs || []).length)) {
        setState({ done: false, error: null, jobs: [], jobIndex: 0, startedAt: null });
      }
    }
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
      const c = document.getElementById('aleks-tnt-code');
      if (c) c.value = detectClassCode() || '';
      refreshUi();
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
