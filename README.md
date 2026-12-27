# ALEKS Time & Topic Scraper

A userscript that walks the ALEKS **Class → Reports → Time and Topic** report month by
month and records, for every student, the time spent and the topics learned/attempted
in each month. Results accumulate across classes and export to CSV.

No student data is ever sent anywhere. Everything is read from the page you are already
looking at and stored locally in your browser (`GM_setValue`, mirrored to
`localStorage`).

---

## Install

### Desktop — Tampermonkey (Chrome, Edge, Firefox, Safari)

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open the raw script URL; Tampermonkey offers to install it.
3. Go to your ALEKS class → **Reports → Time and Topic**. A teal panel appears
   bottom-right.

### iPhone / iPad

Chrome on iOS **cannot** run userscripts — iOS Chrome has no extension support at all.
Your options are:

| App | Notes |
| --- | --- |
| **[Userscripts](https://apps.apple.com/app/userscripts/id1463298887)** (free, open source) | Safari extension. Enable in **Settings → Safari → Extensions**, then add the script in the app. |
| **Stay** (paid) | Safari extension, closer to Tampermonkey in features. |
| **Orion** browser | Supports real Chrome/Firefox extensions, including Tampermonkey. |

On iOS the panel is narrower but fully usable; drag it by its header if it covers
something.

### Automatic updates

Tampermonkey polls `@updateURL` and compares the `@version` line, so a push with a
bumped version propagates within a day (or immediately via *Check for userscript
updates*).

This repo is **public** for exactly that reason: `raw.githubusercontent.com` returns 404
to the anonymous, credential-free request Tampermonkey makes, so a private repo cannot
serve update checks. Only the script is here — it contains selectors and parsing logic,
no student data of any kind.

The iOS Userscripts app does not honour `@updateURL` at all — updates there are always
manual.

---

## Using it

### 1. Check the class

The panel shows the detected **class code** (e.g. `XLAXU-VD4FU`) and **class name**.
The code is the identity used for storage: two sections can share the name
"Algebra 1B", so rows keyed by name alone would silently merge. If either field is
blank, type it in — the override is remembered. **Re-detect** clears the overrides and
reads the page again.

### 2. Choose months

Set a **From** and **To** month, leave **Skip July** ticked, and the grid fills with
every month in between. Untick any you don't want. The selection does not have to be
contiguous — August + December only is fine.

### 3. Months per query

ALEKS limits a date range to 20 weeks, and renders one column per month inside the
range. The script exploits that: at **3 months per query**, an August–June year is 4
queries instead of 11, which means far fewer table reloads. Drop to **1** if a run ever
produces a column-mismatch error.

### 4. Scrape

Press **Scrape this class**. The script will:

1. Select the **Month** period toggle.
2. Open the **filter** dialog.
3. Set the From/To dates to the first and last day of the batch.
4. Apply, wait for the table, and read every row.
5. Repeat for the next batch, with randomised pauses throughout.

The log pane reports each step. **Stop** halts after the current step.

### 5. Other classes

Switch class in ALEKS yourself and press **Scrape this class** again. The active class
lives in ALEKS's server-side session rather than in the URL — both class URLs are
byte-identical — so the script cannot navigate between them. Rows accumulate per class
code, so switching and re-scraping builds a complete set.

### 6. Export

| Button | Output |
| --- | --- |
| **CSV · all classes** | One row per student per month, every class collected. |
| **CSV · this class** | The same, limited to the current class code. |
| **CSV · pivot (learned)** | Students down, months across, topics learned in the cells, with a row total. |

Each export also copies to the clipboard and prints into a selectable text box, because
Safari on iOS handles `a[download]` inconsistently.

**Clear data** wipes stored rows. Re-scraping a month you already have *replaces* that
cell rather than duplicating it, so re-running is safe.

### Long-run CSV columns

```
ClassCode, ClassName, Student, Year, Month, MonthName, Time, Minutes,
TopicsLearned, TopicsAttempted, TotalTimeInALEKS, ScrapedAt
```

`Time` is as ALEKS prints it (`5h 26m`); `Minutes` is the same value as a number, for
charting. Empty `Time`/`TopicsLearned` means ALEKS showed "No data" for that month —
which is different from zero.

---

## Panel controls

- **Drag** the header to move the panel; the position is remembered across reloads.
- **⤢** resets it to the bottom-right corner.
- **▾ / ▸** collapses it to a single bar.
- Click anywhere on the header to collapse; a genuine drag does not trigger that.

---

## If it breaks

ALEKS ships UI changes, and this script keys off their `data-testid` attributes. Every
selector is in one `SEL` object near the top of the file — that is the first place to
look.

| Symptom | Likely cause |
| --- | --- |
| *Could not find the Day / Week / Month toggle* | `data-testid` for the period toggle changed. |
| *Could not set … to … (field reads N)* | The date spinbuttons stopped accepting digit keydowns **and** arrow keys. |
| *No Apply button matched* | The dialog's confirm button is scored heuristically, since its `data-testid` wasn't in the markup sample. Set `applySelector` in the stored prefs to pin it. |
| *Column N shows month M but X was requested* | The table rendered a different range than asked. The script stops deliberately here rather than label data with the wrong month. Try 1 month per query. |
| *The table did not refresh with the requested months* | The report was still loading past the 30 s timeout; try the Slow pace. |

### Why the date fields are awkward

They are not `<input>` elements. They are `contenteditable` `<span role="spinbutton">`
nodes, so assigning `.value` does nothing that React notices. They do expose
`aria-valuenow`, which the script uses as a read-back check: it types the digits as
keydown events, reads the value back, and if it did not land, nudges with ArrowUp /
ArrowDown until it matches. The year is written first, then the month, then the day —
changing the month clamps the day (Dec 31 → Feb 28) and a leap-year Feb 29 depends on
the year.

---

## Privacy

- Student names and figures stay in your browser's local storage and in CSVs you
  export yourself.
- The script makes no network requests of its own; the only one is the browser's own
  update check against the script URL.
- **Clear data** before handing the device to anyone else.
