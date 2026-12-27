// ==UserScript==
// @name         ALEKS Time & Topic Scraper
// @namespace    https://github.com/cdsd/aleks-tnt
// @version      1.1.0
// @description  Scrape monthly time + topics learned from the ALEKS Class Time & Topic report across many months and classes, then export CSV.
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
  // recent builds, so we mirror into localStorage and read from whichever
  // answers. Everything is stored as JSON text.
  // ===========================================================================
  const KEY_STATE = 'aleks_tnt_state_v2';
  const KEY_DATA = 'aleks_tnt_data_v2';
  const KEY_PREFS = 'aleks_tnt_prefs_v2';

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

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));
  const pad2 = (n) => String(n).padStart(2, '0');
  const daysInMonth = (y, m) => new Date(y, m, 0).getDate();
  const monthKey = (y, m) => `${y}-${pad2(m)}`;
  const absMonth = (y, m) => y * 12 + (m - 1);
  const fromAbs = (a) => ({ y: Math.floor(a / 12), m: (a % 12) + 1 });

  function speedScale() {
    return ({ slow: 2.0, normal: 1.0, fast: 0.5 })[prefs().speed] || 1.0;
  }

  /**
   * Jittered pause. Every wait in the run goes through here so the whole pace
   * can be shifted from one preference, and so no two runs have an identical
   * timing fingerprint. Occasionally adds a longer "read the screen" pause.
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
  function prefs() {
    return Object.assign({
      speed: 'normal',
      batchMonths: 3,
      skipJuly: true,
      startMonth: 8,
      startYear: new Date().getFullYear() - 1,
      endMonth: 6,
      endYear: new Date().getFullYear(),
      selected: null,       // array of "YYYY-MM", or null meaning "all in range"
      applySelector: '',    // manual override for the dialog's confirm button
      collapsed: false,
      pos: null,            // {left, top} in px, persisted across reloads
    }, store.get(KEY_PREFS, {}));
  }
  function setPrefs(patch) {
    const next = Object.assign(prefs(), patch);
    store.set(KEY_PREFS, next);
    return next;
  }

  // ===========================================================================
  // ALEKS selectors, in one place so a UI change upstream is a one-line fix.
  // ===========================================================================
  const SEL = {
    periodGroup: '[data-testid="stm-class-tat-report-v2-time-period-toggle"]',
    periodMonth: '[data-testid="stm-class-tat-report-v2-time-period-toggle-button-time-period-month"]',
    filterButton: '[data-testid="stm-class-tat-report-v2-button-show-dialog"]',
    dialog: '[role="dialog"]',
    startPart: (i) => `[data-testid="stm-class-tnt-date-picker-range-start-date-spinbutton-date-${i}"]`,
    endPart: (i) => `[data-testid="stm-class-tnt-date-picker-range-end-date-spinbutton-date-${i}"]`,
    table: '[data-testid="class-tnt-report-table"]',
    bodyRow: '[data-testid="class-tnt-report-table-table-body-row"]',
    nameLink: '[data-testid="stm-tat-report-table-name-cell-link-button"]',
    breadcrumb: '[data-testid="stm-breadcrumb-element-class-link-button"]',
  };

  /** The report lives behind a hash route; only mount the panel there. */
  const ROUTE_RE = /#\/class\/report\/time-and-topic/i;
  const onReportRoute = () => ROUTE_RE.test(location.hash || location.href);

  // ===========================================================================
  // Class identity
  // ---------------------------------------------------------------------------
  // Display names repeat across sections ("Algebra 1B" twice), so the class code
  // is the identity and the name is only a label. The code's own markup carries
  // no distinguishing class -- `aleks-typography three body primary resize` is
  // shared with the class name and the breadcrumb -- so we match on the text
  // pattern instead, which is the only reliable signal available.
  // ===========================================================================
  const CODE_RE = /Class\s*Code\s*:?\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})/i;

  function detectClassCode() {
    const over = getState().codeOverride;
    if (over) return over;
    // Scan the shallow text of candidate nodes rather than document.body.innerText
    // so we do not pick up a code mentioned inside the report table.
    const nodes = $$('div.aleks-typography, span, p, h1, h2, h3')
      .filter((n) => !n.closest('#aleks-tnt-panel') && !n.closest('table'));
    for (const n of nodes) {
      const m = (n.textContent || '').match(CODE_RE);
      if (m) return m[1].toUpperCase();
    }
    const body = (document.body && document.body.textContent) || '';
    const m2 = body.match(CODE_RE);
    return m2 ? m2[1].toUpperCase() : '';
  }

  function detectClassName() {
    const over = getState().nameOverride;
    if (over) return over;
    // 1. The breadcrumb button: it carries aria-current="page".
    const bc = $(SEL.breadcrumb);
    if (bc && (bc.textContent || '').trim()) return bc.textContent.trim();
    // 2. Any breadcrumb-styled text.
    const bt = $('.breadcrumb-button-text');
    if (bt && bt.textContent.trim()) return bt.textContent.trim();
    // 3. A bare typography div of the same size, excluding the class-code div,
    //    the report table, the legend and our own panel.
    const cands = $$('div.aleks-typography.three.body.primary.resize').filter((d) => {
      const t = (d.textContent || '').trim();
      return t && !CODE_RE.test(t) && !d.closest('table') &&
        !d.closest('.aleks-legend') && !d.closest('#aleks-tnt-panel');
    });
    return cands.length ? cands[0].textContent.trim() : '';
  }

  /** Stable identity for storage: prefer the code, fall back to the name. */
  function classId() {
    return detectClassCode() || detectClassName() || '(unknown class)';
  }

  // ===========================================================================
  // Interaction helpers
  // ===========================================================================
  /**
   * Click the way a mouse would. A bare .click() works on most of these
   * buttons, but pointer/mouse events first keeps React's synthetic handlers
   * and any :active styling behaving normally, and it costs nothing.
   */
  function humanClick(el) {
    try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* ignore */ }
    const r = el.getBoundingClientRect();
    const x = r.left + r.width * (0.3 + Math.random() * 0.4);
    const y = r.top + r.height * (0.3 + Math.random() * 0.4);
    const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window };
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

  function pressKey(el, key, code) {
    const init = { key, code: code || key, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  // ===========================================================================
  // Step 1 — select the Month period
  // ===========================================================================
  async function ensureMonthPeriod() {
    const btn = await waitFor(() => $(SEL.periodMonth), 20000);
    if (!btn) throw new Error('Could not find the Day / Week / Month toggle.');
    if (btn.getAttribute('aria-checked') === 'true') return;
    log('Selecting the Month period…');
    await jitter(250, 700);
    humanClick(btn);
    const ok = await waitFor(() => {
      const b = $(SEL.periodMonth);
      return b && b.getAttribute('aria-checked') === 'true';
    }, 10000);
    if (!ok) throw new Error('The Month period did not become selected.');
    await jitter(600, 1400);
  }

  // ===========================================================================
  // Step 2 — the date range dialog
  // ===========================================================================
  async function openFilterDialog() {
    if ($(SEL.startPart(0))) return true;
    const btn = await waitFor(() => $(SEL.filterButton), 20000);
    if (!btn) throw new Error('Could not find the filter button.');
    log('Opening the filter dialog…');
    await jitter(200, 600);
    humanClick(btn);
    const ok = await waitFor(() => $(SEL.startPart(0)), 12000);
    if (!ok) throw new Error('The filter dialog did not open.');
    await jitter(300, 900);
    return true;
  }

  /**
   * Set one date spinbutton (month / day / year).
   *
   * These are contenteditable spans with role="spinbutton", not inputs -- you
   * cannot assign .value and have React notice. They do expose aria-valuenow,
   * which gives us a verifiable target: type the digits, read the value back,
   * and if it did not land, nudge with Arrow keys until it matches. The
   * read-back is the point; we never assume the field took our input.
   */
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

    // Fallback: arrow keys, bounded so a stuck field cannot spin forever.
    const span = width === 4 ? 24 : 40;
    for (let i = 0; i < span; i++) {
      const now = current();
      if (now === target) return true;
      if (!Number.isFinite(now)) break;
      pressKey(el, now < target ? 'ArrowUp' : 'ArrowDown');
      await jitter(25, 70);
    }
    return current() === target;
  }

  /**
   * Fill both ends of the range.
   * Order matters: year, then month, then day. Changing the month can clamp the
   * day (Dec 31 -> Feb 28) and a leap-year Feb 29 depends on the year, so the
   * day is always written last.
   */
  async function setDateRange(start, end) {
    const parts = [
      [SEL.startPart(2), start.y, 4], [SEL.startPart(0), start.m, 2], [SEL.startPart(1), start.d, 2],
      [SEL.endPart(2), end.y, 4], [SEL.endPart(0), end.m, 2], [SEL.endPart(1), end.d, 2],
    ];
    for (const [sel, val, width] of parts) {
      const el = $(sel);
      if (!el) throw new Error('Date field missing: ' + sel);
      if (!await setDatePart(el, val, width)) {
        throw new Error(`Could not set ${sel} to ${val} ` +
          `(field reads ${el.getAttribute('aria-valuenow')}).`);
      }
    }
    log(`Range set to ${pad2(start.m)}/${pad2(start.d)}/${start.y} – ` +
        `${pad2(end.m)}/${pad2(end.d)}/${end.y}`);
    await jitter(300, 800);
  }

  /**
   * Press the dialog's confirm button.
   * The markup sample stops at .dialog-body, so the footer button's testid is
   * unknown here; we score buttons by text and testid and exclude close/cancel.
   * Set `applySelector` in prefs to pin it if the heuristic ever picks wrong.
   */
  async function applyDialog() {
    const p = prefs();
    const root = $(SEL.dialog) ||
      ($('.dialog-body') && $('.dialog-body').parentElement) || document;
    let btn = p.applySelector ? ($(p.applySelector, root) || $(p.applySelector)) : null;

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
      const el = $(SEL.endPart(2));
      if (el) { el.focus(); pressKey(el, 'Enter'); }
    }

    // The dialog closing is our signal that it was accepted.
    await waitFor(() => !$(SEL.startPart(0)), 8000);
    await jitter(700, 1600);
  }

  // ===========================================================================
  // Step 3 — read the table
  // ===========================================================================
  /**
   * The month columns, in display order.
   * Each <th> holds its "12/01 - 12/31" label and each <td> points back with
   * headers="column-header-11", so cells are joined to columns by id rather
   * than by position. That is what lets one query return several months.
   */
  function monthColumns() {
    const table = $(SEL.table);
    if (!table) return [];
    return $$('thead th[id^="column-header-"]', table).map((th) => {
      const tail = th.id.replace('column-header-', '');
      if (/^(name|totalTimeAleks|totalTimeRange)$/.test(tail)) return null;
      const labels = $$('.aleks-typography', th).map((d) => (d.textContent || '').trim());
      const range = labels.find((t) => /^\d{1,2}\/\d{1,2}\s*[-–]\s*\d{1,2}\/\d{1,2}$/.test(t)) || '';
      return { id: th.id, month: range ? Number(range.split('/')[0]) : null, label: range };
    }).filter(Boolean);
  }

  function parseTopics(td) {
    // Preferred: the aria-label, e.g. "28 learned 42 attempted".
    const labelled = $$('[aria-label]', td)
      .map((d) => d.getAttribute('aria-label') || '')
      .find((s) => /learned/i.test(s));
    if (labelled) {
      const m = labelled.match(/(\d+)\s*learned\s*(\d+)\s*attempted/i);
      if (m) return { learned: Number(m[1]), attempted: Number(m[2]) };
      const only = labelled.match(/(\d+)\s*learned/i);
      if (only) return { learned: Number(only[1]), attempted: null };
    }
    // Fallback: the visible "(28/42)" text.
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

  /** Scrape the visible table for `expected` = [{y, m}] in display order. */
  function scrapeTable(cls, expected) {
    const table = $(SEL.table);
    if (!table) throw new Error('Report table not found.');
    const cols = monthColumns();
    if (!cols.length) throw new Error('No month columns found in the table header.');

    // The header month numbers must match what we asked for. If they do not, we
    // stop rather than attach the right numbers to the wrong month.
    for (let i = 0; i < Math.min(cols.length, expected.length); i++) {
      if (cols[i].month && cols[i].month !== expected[i].m) {
        throw new Error(`Column ${i + 1} shows month ${cols[i].month} but ` +
          `${expected[i].m} was requested — stopping rather than mislabel data.`);
      }
    }
    if (cols.length !== expected.length) {
      log(`Note: ${cols.length} month column(s) rendered for ${expected.length} requested.`, 'warn');
    }

    const out = [];
    for (const tr of $$(SEL.bodyRow, table)) {
      const nameEl = $(SEL.nameLink, tr) || $('[role="rowheader"]', tr);
      const student = nameEl ? (nameEl.textContent || '').trim() : '';
      if (!student) continue;
      const totalTd = $('td.column-totalTimeAleks', tr);
      const totalAleks = totalTd ? parseTime(totalTd) : null;
      const tds = $$('td', tr);

      cols.forEach((col, i) => {
        const exp = expected[i];
        if (!exp) return;
        const td = tds.find((c) => (c.getAttribute('headers') || '') === col.id);
        if (!td) return;
        const text = (td.textContent || '').trim();
        const noData = /No data/i.test(text) || text === '-';
        const time = noData ? null : parseTime(td);
        const topics = noData ? { learned: null, attempted: null } : parseTopics(td);
        out.push({
          classCode: cls.code,
          className: cls.name,
          student,
          year: exp.y,
          month: exp.m,
          monthName: MONTH_NAMES[exp.m - 1],
          monthLabel: col.label,
          time,
          minutes: timeToMinutes(time),
          learned: topics.learned,
          attempted: topics.attempted,
          totalTimeInAleks: totalAleks,
          scrapedAt: new Date().toISOString(),
        });
      });
    }
    return out;
  }

  /** Wait until the header's first month column matches what we requested. */
  async function waitForTable(expected) {
    const ok = await waitFor(() => {
      const cols = monthColumns();
      if (!cols.length || !cols[0].month) return false;
      return cols[0].month === expected[0].m ? cols : false;
    }, 30000, 350);
    if (!ok) throw new Error('The table did not refresh with the requested months.');
    await jitter(400, 1100);
    return ok;
  }

  // ===========================================================================
  // Accumulated data
  // ===========================================================================
  const allRows = () => store.get(KEY_DATA, []);

  /** Re-scraping a month replaces that cell rather than duplicating it. */
  function mergeRows(newRows) {
    const rows = allRows();
    const idx = new Map();
    const k = (r) => `${r.classCode}|${r.student}|${monthKey(r.year, r.month)}`;
    rows.forEach((r, i) => idx.set(k(r), i));
    for (const r of newRows) {
      const key = k(r);
      if (idx.has(key)) rows[idx.get(key)] = r;
      else { idx.set(key, rows.length); rows.push(r); }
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
   * Group the selected months into queries.
   * Only calendar-consecutive months can share a query, since ALEKS renders one
   * column per month within a single contiguous range. The cap is 4 because the
   * four longest consecutive months (123 days, about 17.6 weeks) still fit
   * inside the 20-week maximum the dialog enforces.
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

  // ===========================================================================
  // Run state machine
  // ---------------------------------------------------------------------------
  // Nothing lives in a closure: every step writes its position to storage, so a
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

        const batches = st.batches || [];
        if (st.batchIndex >= batches.length) {
          setState({ active: false, done: true });
          log(`Finished ${st.classLabel || ''} — ${batches.length} quer` +
              `${batches.length === 1 ? 'y' : 'ies'}. Switch class and run again, ` +
              'or export the CSV.', 'ok');
          break;
        }

        const batch = batches[st.batchIndex];
        log(`Query ${st.batchIndex + 1}/${batches.length}: ` +
            batch.map((b) => `${pad2(b.m)}/${b.y}`).join(', '));

        await ensureMonthPeriod();
        await openFilterDialog();
        const { start, end } = batchRange(batch);
        await setDateRange(start, end);
        await applyDialog();
        await waitForTable(batch);

        const cls = { code: st.classCode || classId(), name: st.className || detectClassName() };
        const rows = scrapeTable(cls, batch);
        const total = mergeRows(rows);
        log(`Captured ${rows.length} cell(s). Stored rows: ${total}.`, 'ok');

        setState({ batchIndex: st.batchIndex + 1 });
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
    const batches = planBatches();
    if (!batches.length) { log('No months selected.', 'warn'); return; }
    const code = detectClassCode();
    const name = detectClassName();
    if (!code) {
      log('Class code not found — set it in the panel so rows are not merged ' +
          'with another section of the same name.', 'warn');
    }
    setState({
      active: true, done: false, error: null,
      batches, batchIndex: 0,
      classCode: code || name || '(unknown class)',
      className: name || '',
      classLabel: [name, code].filter(Boolean).join(' · '),
    });
    const n = batches.reduce((a, b) => a + b.length, 0);
    log(`Starting ${name || '(class)'} ${code ? '(' + code + ')' : ''}: ` +
        `${n} month(s) in ${batches.length} quer${batches.length === 1 ? 'y' : 'ies'}.`);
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
    if (!st.batches) setState({ batches: planBatches(), batchIndex: 0 });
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

  function buildLongCsv(rows) {
    const head = ['ClassCode', 'ClassName', 'Student', 'Year', 'Month', 'MonthName',
      'Time', 'Minutes', 'TopicsLearned', 'TopicsAttempted', 'TotalTimeInALEKS', 'ScrapedAt'];
    const lines = [head.join(',')];
    const sorted = rows.slice().sort((a, b) =>
      (a.classCode || '').localeCompare(b.classCode || '') ||
      a.student.localeCompare(b.student) ||
      absMonth(a.year, a.month) - absMonth(b.year, b.month));
    for (const r of sorted) {
      lines.push([r.classCode, r.className, r.student, r.year, pad2(r.month), r.monthName,
        r.time, r.minutes, r.learned, r.attempted, r.totalTimeInAleks, r.scrapedAt]
        .map(csvEscape).join(','));
    }
    return lines.join('\r\n');
  }

  /** Students down, months across, topics learned in the cells. */
  function buildPivotCsv(rows) {
    const keys = [];
    const seen = new Set();
    rows.slice().sort((a, b) => absMonth(a.year, a.month) - absMonth(b.year, b.month))
      .forEach((r) => {
        const k = monthKey(r.year, r.month);
        if (!seen.has(k)) { seen.add(k); keys.push(k); }
      });
    const byStudent = new Map();
    for (const r of rows) {
      const sk = `${r.classCode}|${r.student}`;
      if (!byStudent.has(sk)) {
        byStudent.set(sk, { code: r.classCode, name: r.className, student: r.student, cells: {} });
      }
      byStudent.get(sk).cells[monthKey(r.year, r.month)] = r.learned;
    }
    const lines = [['ClassCode', 'ClassName', 'Student'].concat(keys).concat(['Total']).join(',')];
    const sorted = Array.from(byStudent.values()).sort((a, b) =>
      (a.code || '').localeCompare(b.code || '') || a.student.localeCompare(b.student));
    for (const s of sorted) {
      let total = 0;
      const cells = keys.map((k) => {
        const v = s.cells[k];
        if (typeof v === 'number') total += v;
        return v == null ? '' : v;
      });
      lines.push([s.code, s.name, s.student].concat(cells).concat([total])
        .map(csvEscape).join(','));
    }
    return lines.join('\r\n');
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
   * and drop the text into a selectable box.
   */
  function deliverCsv(text, filename) {
    if (!text || text.indexOf('\r\n') === -1) {
      log('Nothing to export yet.', 'warn');
      return;
    }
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
      const host = document.getElementById('aleks-tnt-export') || document.body;
      host.appendChild(box);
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
  // ===========================================================================
  const CSS = `
#aleks-tnt-panel{position:fixed;right:12px;bottom:12px;width:370px;max-height:84vh;
 display:flex;flex-direction:column;z-index:2147483000;background:#fff;border:1px solid #c7d0d0;
 border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,.18);
 font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1f2626}
#aleks-tnt-panel.tnt-collapsed{width:auto;max-height:none}
#aleks-tnt-panel.tnt-collapsed .tnt-body{display:none}
#aleks-tnt-panel.tnt-dragging{opacity:.9;user-select:none}
#aleks-tnt-panel .tnt-head{display:flex;align-items:center;gap:8px;padding:9px 10px;
 background:#0b6e6e;color:#fff;border-radius:9px 9px 0 0;cursor:grab;touch-action:none;
 flex:0 0 auto}
#aleks-tnt-panel.tnt-collapsed .tnt-head{border-radius:9px}
#aleks-tnt-panel.tnt-dragging .tnt-head{cursor:grabbing}
#aleks-tnt-panel .tnt-head b{flex:1;font-weight:600;font-size:13px}
#aleks-tnt-panel .tnt-head .tnt-grip{opacity:.75;font-size:14px;letter-spacing:1px}
#aleks-tnt-panel .tnt-head button{background:transparent;border:0;color:#fff;cursor:pointer;
 font-size:14px;padding:0 4px;line-height:1}
#aleks-tnt-panel .tnt-body{padding:10px;overflow:auto;flex:1 1 auto}
#aleks-tnt-panel fieldset{border:1px solid #dde3e3;border-radius:8px;margin:0 0 10px;padding:8px}
#aleks-tnt-panel legend{font-weight:600;font-size:12px;padding:0 4px;color:#44514f}
#aleks-tnt-panel label{display:block;margin:4px 0;font-size:12px}
#aleks-tnt-panel select,#aleks-tnt-panel input[type=text],#aleks-tnt-panel textarea{
 width:100%;padding:4px 6px;border:1px solid #c7d0d0;border-radius:6px;font-size:12px;
 background:#fff;color:#1f2626;box-sizing:border-box}
#aleks-tnt-panel .tnt-row{display:flex;gap:6px}
#aleks-tnt-panel .tnt-row>*{flex:1;min-width:0}
#aleks-tnt-panel .tnt-btn{display:inline-block;margin:3px 3px 0 0;padding:6px 10px;
 border:1px solid #0b6e6e;background:#0b6e6e;color:#fff;border-radius:6px;cursor:pointer;font-size:12px}
#aleks-tnt-panel .tnt-btn.sec{background:#fff;color:#0b6e6e}
#aleks-tnt-panel .tnt-btn.warn{background:#fff;color:#a11;border-color:#a11}
#aleks-tnt-panel .tnt-btn:disabled{opacity:.45;cursor:default}
#aleks-tnt-panel .tnt-months{display:grid;grid-template-columns:1fr 1fr;gap:2px 8px;
 max-height:170px;overflow:auto;margin:4px 0}
#aleks-tnt-panel .tnt-months label{margin:1px 0;white-space:nowrap}
#aleks-tnt-panel #aleks-tnt-log{height:120px;overflow:auto;background:#f6f8f8;
 border:1px solid #e2e8e8;border-radius:6px;padding:6px;
 font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
#aleks-tnt-panel .tnt-log-line{white-space:pre-wrap;word-break:break-word}
#aleks-tnt-panel .tnt-ok{color:#0a6b3d}
#aleks-tnt-panel .tnt-warn{color:#8a5a00}
#aleks-tnt-panel .tnt-err{color:#a11}
#aleks-tnt-panel .tnt-status{font-size:12px;margin:0 0 8px;padding:6px;border-radius:6px;
 background:#f1f6f6}
#aleks-tnt-panel .tnt-note{font-size:11px;color:#44514f;margin:4px 0}
#aleks-tnt-panel .tnt-chk{display:flex;align-items:center;gap:6px}
#aleks-tnt-panel .tnt-chk input{width:auto}
#aleks-tnt-panel #aleks-tnt-csvbox textarea{font:11px ui-monospace,Menlo,monospace}
@media (prefers-color-scheme:dark){
 #aleks-tnt-panel{background:#182020;color:#e6eceb;border-color:#2e3a3a}
 #aleks-tnt-panel fieldset{border-color:#2e3a3a}
 #aleks-tnt-panel legend,#aleks-tnt-panel .tnt-note{color:#9fb0ae}
 #aleks-tnt-panel select,#aleks-tnt-panel input,#aleks-tnt-panel textarea{
  background:#101616;color:#e6eceb;border-color:#2e3a3a}
 #aleks-tnt-panel #aleks-tnt-log,#aleks-tnt-panel .tnt-status{background:#101616;border-color:#2e3a3a}
 #aleks-tnt-panel .tnt-btn.sec{background:#182020;color:#5bc8c8}
 #aleks-tnt-panel .tnt-btn.warn{background:#182020;color:#ff8a8a;border-color:#ff8a8a}
}
@media (max-width:480px){ #aleks-tnt-panel{width:min(94vw,370px)} }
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

  const monthOpts = () => MONTH_NAMES.map((n, i) => [i + 1, n]);
  function yearOpts() {
    const now = new Date().getFullYear();
    const out = [];
    for (let y = now - 6; y <= now + 2; y++) out.push([y, String(y)]);
    return out;
  }

  /**
   * Make the panel draggable by its header, and remember where it was put.
   *
   * The header is both the drag handle and the collapse toggle, so we track how
   * far the pointer travelled and swallow the click that follows a real drag --
   * otherwise every reposition would also collapse the panel.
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

    // Swallow the click that ends a genuine drag, so it does not also toggle.
    handle.addEventListener('click', (e) => {
      if (moved > 5) { e.stopPropagation(); e.preventDefault(); moved = 0; }
    }, true);
  }

  /** Position by left/top, clamped so the panel can never be dragged off-screen. */
  function applyPos(panel, left, top) {
    const w = panel.offsetWidth || 370;
    const h = panel.offsetHeight || 80;
    const maxL = Math.max(0, window.innerWidth - Math.min(w, window.innerWidth));
    const maxT = Math.max(0, window.innerHeight - 40); // always leave the header reachable
    panel.style.left = Math.min(Math.max(0, left), maxL) + 'px';
    panel.style.top = Math.min(Math.max(0, top), maxT) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }

  function restorePos(panel) {
    const p = prefs().pos;
    if (p && Number.isFinite(p.left) && Number.isFinite(p.top)) applyPos(panel, p.left, p.top);
  }

  function buildPanel() {
    if (document.getElementById('aleks-tnt-panel')) return;
    (document.head || document.documentElement).appendChild(el('style', { text: CSS }));

    const p = prefs();
    const panel = el('div', { id: 'aleks-tnt-panel' });
    if (p.collapsed) panel.classList.add('tnt-collapsed');

    // --- header (drag handle + collapse) -------------------------------------
    const caret = el('button', { id: 'aleks-tnt-caret', title: 'Collapse or expand',
      text: p.collapsed ? '▸' : '▾' });
    const head = el('div', { class: 'tnt-head', title: 'Drag to move' }, [
      el('span', { class: 'tnt-grip', text: '⠿' }),
      el('b', { text: 'ALEKS Time & Topic' }),
      el('button', { title: 'Reset position',
        text: '⤢',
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

    // --- class ---------------------------------------------------------------
    const fsC = el('fieldset', {}, [el('legend', { text: 'Class' })]);
    const codeIn = el('input', { type: 'text', id: 'aleks-tnt-code', placeholder: 'Class code' });
    const nameIn = el('input', { type: 'text', id: 'aleks-tnt-name', placeholder: 'Class name' });
    codeIn.value = detectClassCode();
    nameIn.value = detectClassName();
    codeIn.onchange = () => { setState({ codeOverride: codeIn.value.trim().toUpperCase() || null }); renderStatus(); };
    nameIn.onchange = () => { setState({ nameOverride: nameIn.value.trim() || null }); renderStatus(); };
    fsC.appendChild(el('label', { text: 'Code (identity)' }, [codeIn]));
    fsC.appendChild(el('label', { text: 'Name (label)' }, [nameIn]));
    fsC.appendChild(el('div', { class: 'tnt-note',
      text: 'Both are read from the page. The code is what distinguishes two ' +
            'sections with the same name — rows are stored under it.' }));
    fsC.appendChild(el('button', { class: 'tnt-btn sec', text: 'Re-detect',
      onclick: () => {
        setState({ codeOverride: null, nameOverride: null });
        codeIn.value = detectClassCode();
        nameIn.value = detectClassName();
        renderStatus();
      } }));
    body.appendChild(fsC);

    // --- months --------------------------------------------------------------
    const fsM = el('fieldset', {}, [el('legend', { text: 'Months' })]);
    const sm = select(monthOpts(), p.startMonth, onRangeChange);
    const sy = select(yearOpts(), p.startYear, onRangeChange);
    const em = select(monthOpts(), p.endMonth, onRangeChange);
    const ey = select(yearOpts(), p.endYear, onRangeChange);
    const r1 = el('div', { class: 'tnt-row' }, [
      el('label', { text: 'From' }, [sm]), el('label', { text: ' ' }, [sy])]);
    const r2 = el('div', { class: 'tnt-row' }, [
      el('label', { text: 'To' }, [em]), el('label', { text: ' ' }, [ey])]);
    fsM.appendChild(r1);
    fsM.appendChild(r2);

    const skipBox = el('input', { type: 'checkbox' });
    skipBox.checked = !!p.skipJuly;
    skipBox.onchange = onRangeChange;
    fsM.appendChild(el('label', { class: 'tnt-chk' }, [skipBox, el('span', { text: 'Skip July' })]));

    function onRangeChange() {
      setPrefs({
        startMonth: Number(sm.value), startYear: Number(sy.value),
        endMonth: Number(em.value), endYear: Number(ey.value),
        skipJuly: skipBox.checked, selected: null,
      });
      renderMonthGrid();
      renderStatus();
    }

    fsM.appendChild(el('div', { class: 'tnt-months', id: 'tnt-month-grid' }));
    fsM.appendChild(el('div', {}, [
      el('button', { class: 'tnt-btn sec', text: 'All', onclick: () => toggleAllMonths(true) }),
      el('button', { class: 'tnt-btn sec', text: 'None', onclick: () => toggleAllMonths(false) }),
    ]));
    fsM.appendChild(el('div', { class: 'tnt-note',
      text: 'Untick any month to skip it — the selection need not be contiguous.' }));
    body.appendChild(fsM);

    // --- run -----------------------------------------------------------------
    const fsR = el('fieldset', {}, [el('legend', { text: 'Run' })]);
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
      text: 'ALEKS caps a range at 20 weeks, so at most 4 months fit in one query. ' +
            'Fewer queries means fewer table reloads.' }));
    fsR.appendChild(el('button', { class: 'tnt-btn', id: 'tnt-start',
      text: 'Scrape this class', onclick: startRun }));
    fsR.appendChild(el('button', { class: 'tnt-btn warn', id: 'tnt-stop',
      text: 'Stop', onclick: stopRun }));
    fsR.appendChild(el('div', { class: 'tnt-note',
      text: 'For another class: switch class in ALEKS, then press Scrape again. ' +
            'Results accumulate per class code.' }));
    body.appendChild(fsR);

    // --- export --------------------------------------------------------------
    const fsE = el('fieldset', { id: 'aleks-tnt-export' }, [el('legend', { text: 'Export' })]);
    fsE.appendChild(el('div', { id: 'tnt-data-note', class: 'tnt-note' }));
    fsE.appendChild(el('button', { class: 'tnt-btn', text: 'CSV · all classes',
      onclick: () => deliverCsv(buildLongCsv(rowsForScope(false)), 'aleks-time-topics-all.csv') }));
    fsE.appendChild(el('button', { class: 'tnt-btn sec', text: 'CSV · this class',
      onclick: () => deliverCsv(buildLongCsv(rowsForScope(true)),
        `aleks-time-topics-${String(classId()).replace(/\W+/g, '-')}.csv`) }));
    fsE.appendChild(el('button', { class: 'tnt-btn sec', text: 'CSV · pivot (learned)',
      onclick: () => deliverCsv(buildPivotCsv(rowsForScope(false)), 'aleks-topics-learned-pivot.csv') }));
    fsE.appendChild(el('button', { class: 'tnt-btn warn', text: 'Clear data',
      onclick: () => {
        if (window.confirm('Delete every scraped row from storage?')) {
          store.set(KEY_DATA, []);
          renderStatus();
          log('Stored data cleared.', 'warn');
        }
      } }));
    body.appendChild(fsE);

    // --- log -----------------------------------------------------------------
    body.appendChild(el('fieldset', {}, [
      el('legend', { text: 'Log' }), el('div', { id: 'aleks-tnt-log' }),
    ]));

    document.body.appendChild(panel);
    restorePos(panel);
    makeDraggable(panel, head);
    window.addEventListener('resize', () => {
      const r = panel.getBoundingClientRect();
      if (prefs().pos) applyPos(panel, r.left, r.top); // re-clamp into the new viewport
    });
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
      grid.appendChild(el('div', { class: 'tnt-note', text: 'The end month is before the start month.' }));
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
    const months = selectedMonths().length;
    const batches = planBatches().length;

    let head;
    if (st.active) head = `Running — query ${(st.batchIndex || 0) + 1}/${(st.batches || []).length}.`;
    else if (st.error) head = 'Stopped: ' + st.error;
    else if (st.done) head = 'Last run finished.';
    else head = 'Idle.';

    const code = detectClassCode();
    s.textContent = `${head} ${months} month(s) → ${batches} quer${batches === 1 ? 'y' : 'ies'}. ` +
      `Class: ${detectClassName() || '?'}${code ? ' · ' + code : ' · no code found'}.`;

    const note = document.getElementById('tnt-data-note');
    if (note) note.textContent = `${rows.length} row(s) stored across ${classes.size} class(es).`;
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
  // hashchange and history for that, and rely on the stored state machine for
  // genuine reloads.
  // ===========================================================================
  async function init() {
    if (!onReportRoute()) return;
    const found = await waitFor(() => $(SEL.table) || $(SEL.periodGroup), 60000, 500);
    if (!found) return;
    buildPanel();
    log('Panel ready — Time & Topic report detected.');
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
      const n = document.getElementById('aleks-tnt-name');
      if (c) c.value = detectClassCode();
      if (n) n.value = detectClassName();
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
