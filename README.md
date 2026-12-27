# ALEKS Time & Topic Scraper

A userscript that walks the ALEKS **Class → Reports → Time and Topic** report and
records, for every student, the time spent and the topics learned/attempted — broken
down by **month, week or day**. Results accumulate across classes, can be previewed in
the panel, and export to CSV.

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

The panel's sections follow the order you work in: **Class → Breakdown → Months →
Gradebook → Run → Student report → Export → Display → Log.** Breakdown and Months are
open by default; the rest start closed and remember whether you opened them.

### 1. Check the class

The panel shows the detected **class code** (e.g. `XLAXU-VD4FU`), which is **read-only**.
It is the identity used for storage: two sections can share the name "Algebra 1B", so
rows keyed by name alone would silently merge, and a typo in the code would do the same
damage in reverse. **Re-detect** re-reads the page.

Below it, set an **alias** — something like `Period 4` that is easier to recognise than
`XLAXU-VD4FU`. Aliases are stored per class code and resolved **when you export**, so
renaming a section also relabels rows you scraped earlier. Clear the field to fall back
to the ALEKS name. The alias is what appears in the `ClassName` column.

### 2. Choose the breakdown

Tick any of **Month**, **Week**, **Day**. Each ticked breakdown is a separate pass over
the same months, so ticking all three triples the number of queries — but each query
costs the same single table load whichever view it is in. The report renders one column
per period inside the range, so a one-month range in Day view returns ~30 columns at
once.

Weeks are aligned by ALEKS (Sunday-start) rather than by the script, so a week column
can overlap two months. The row records that week's real start and end dates.

### 3. Choose months

The range **defaults to the current school year, August through June**, and rolls over
on 1 August: today that is August 2026 – June 2027; from 1 August 2027 it becomes
August 2027 – June 2028. January through July still belong to the year that began the
previous August, so the range does not jump early.

This is computed, not stored, so it cannot go stale. The moment you change any of the
From/To dropdowns the range is **pinned** and stops rolling over — the note under the
month grid says which mode you are in. **This school year** puts it back on automatic.

Set a **From** and **To** month, leave **Skip July** ticked, and the grid fills with
every month in between. Untick any you don't want. The selection does not have to be
contiguous — August + December only is fine.

### 4. Months per query

ALEKS limits a date range to 20 weeks, and renders one column per month inside the
range. The script exploits that: at **3 months per query**, an August–June year is 4
queries instead of 11, which means far fewer table reloads. Drop to **1** if a run ever
produces a column-mismatch error.

### 5. Scrape

Press **Scrape this class**. The script will:

1. Select the **Day / Week / Month** period toggle for this pass.
2. Open the **filter** dialog.
3. For each end of the range: open the calendar, page to the target month, click
   the exact day cell, and press **Save**.
4. Apply, wait for the table, and read every row.
5. Repeat for the next batch, with randomised pauses throughout.

The log pane reports each step. **Stop** halts after the current step.

### 6. Other classes

Switch class in ALEKS yourself and press **Scrape this class** again. The active class
lives in ALEKS's server-side session rather than in the URL — both class URLs are
byte-identical — so the script cannot navigate between them. Rows accumulate per class
code, so switching and re-scraping builds a complete set.

### 7. Gradebook: quota and marking periods

**Topics required per month** (default 32) drives a running ledger. A shortfall carries
forward, and the next month's topics pay off that debt *before* they count toward the
current month:

| | Nov | Dec |
| --- | --- | --- |
| Completed | 24 | 32 |
| Opening balance | 0 | −8 |
| Makeup applied | 0 | **8** |
| Applied to this month | 24 | **24** |
| Shortfall this month | 8 | **8** |
| Closing balance | −8 | **−8** |

So December's 32 topics earn only 24 of gradebook credit — the first 8 were makeup — and
the student is still 8 behind. A 40-topic December would clear the debt and close at 0,
after which months count clean again. `AppliedToMonth` is capped at the quota, so no
month can be credited above it.

**Surpluses do not bank.** The closing balance is clamped at 0, so only debt rolls
forward: 40 topics in October does not excuse 24 in November, which still closes at −8.
The surplus is still reported in `SurplusThisMonth` — it just is not carried.

The **Carry surplus forward** checkbox turns that off, giving a single running balance in
which an over-quota month banks credit against later shortfalls. It is unticked by
default.

Both modes keep the raw per-month `Completed` visible, so November's 24 and December's 32
are always there to compare alongside the balance.

Monthly totals come from month rows where they exist, otherwise from summing day rows
for that calendar month. Week rows are never used for the ledger, because ALEKS aligns
weeks to Sunday and they straddle month boundaries.

> A month that was **scraped and showed no activity** counts as a real zero and costs the
> full quota. A month that was **never scraped** is absent from the ledger entirely and
> the balance carries across the gap — otherwise the ledger would invent deficits for
> months you simply have not collected yet.

**Marking periods**, one per line:

```
MP1, 2026-08-25, 2026-11-07
MP2, 2027-01-26
MP3, 2027-04-02, 40
```

- `Name, start, end` gives explicit bounds.
- `Name, end` starts the day after the previous line's end.
- A trailing number is a custom target; without one the target is the monthly quota
  pro-rated by the period's length, and the `Source` column says `target derived`.
- Dates accept `YYYY-MM-DD` or `M/D/YYYY`. Lines starting with `#` are ignored.

The panel validates as you type and lists each period's resolved dates and target.

Attribution prefers **day** rows, which land exactly. Without them, month or week rows
are used only when they fall *entirely* inside the period — a week spanning the boundary
is excluded rather than split. `CoverageDays` / `CoveragePercent` report how much of the
period the attributed rows actually account for, so partial data is visible rather than
silently understated. **For marking periods that do not align to month boundaries (like
one ending Jan 26), scrape at day granularity** — otherwise coverage will be poor.

### 8. Student report

Pick a student in **Student report** and a window opens with everything about them in
one place:

- a chart of each month's **true** topic count against the quota line, with the part
  that was makeup shown separately and the carried deficit hanging below zero;
- the same figures as a table — Did, Makeup, Counted, Short, Over, Balance per month;
- **Download SVG** (vector, so it stays sharp and editable in Illustrator, Figma, Docs
  or Slides) and a CSV of just that student.

Clicking any student's row in the export preview opens the same report.

The chart answers the question the spreadsheet makes you reconstruct: *they did 40 in
December, so why are they still behind?* The orange band is the eight that went to
paying off November, the blue is what actually counted, and the red bar below the line
is what still carries forward.

### 9. Export

Everything lives under one **Scope** so the files can never disagree with each other:

| Control | Effect |
| --- | --- |
| **Scope** | All classes, or this class only. Governs the preview, the CSV and the XLSX alike. |
| **View** | What Preview and the CSV show: every record, monthly + balance, or a pivot. |
| **Pivot by / Value** | Only shown for the pivot view. Value can be topics learned, attempted, **learned / attempted** in one cell, or minutes. |

**Download XLSX** gives the whole picture for that scope, one tab each:

| Tab | What's on it |
| --- | --- |
| **Rows** | One record per line — student × period. The tab to run your own formulas against. |
| **Monthly** | The true figures *beside* the running balance: Completed, Attempted, Minutes, Opening, Makeup, Applied, Shortfall, Surplus, Closing. |
| **Pivot day / week / month** | One tab per granularity you actually scraped, so week and month sit in the same file. Students down, periods across, with a row total. |
| **Marking periods** | Per student per marking period, with how much of the period the scraped rows actually cover. |
| **Info** | When it was generated, the scrape window, row counts, the quota and carry setting, and the marking-period definitions. |

**Preview** renders the selected view as a scrollable table inside the panel (first 400
rows on screen; downloads are never capped). **CSV of this view** writes just that one
view, for Sheets.

The ledger and marking-period columns **repeat** across every row of the month or period
they describe, on the Rows tab. That is deliberate denormalisation: filter to
`Granularity = month` and you have the ledger on its own; filter to one `MarkingPeriod`
and you have that period's figures.

The XLSX is written by about 150 lines in the script rather than a library — an `.xlsx`
is a ZIP of XML, and the entries are stored uncompressed, which Excel, LibreOffice and
Sheets all accept. No CDN fetch on every ALEKS page load, and it works offline.

Downloads also copy to the clipboard and print into a selectable text box, because
Safari on iOS handles `a[download]` inconsistently.

**Clear data** wipes stored rows. Re-scraping a month you already have *replaces* that
cell rather than duplicating it, so re-running is safe.

### Long-run CSV columns

43 columns in three groups.

**The scraped cell** (17):

```
ClassCode, ClassName, Student, Granularity, PeriodStart, PeriodEnd, PeriodLabel,
DayOfWeek, Year, Month, MonthName, Time, Minutes, TopicsLearned, TopicsAttempted,
TotalTimeInALEKS, ScrapedAt
```

**The monthly ledger** for that row's calendar month (10):

```
Quota, MonthSource, MonthCompleted, MonthOpeningBalance, MonthMakeupApplied,
MonthAppliedToMonth, MonthShortfall, MonthSurplus, MonthClosingBalance,
MonthPercentOfQuota
```

**The marking period** containing that row (15), blank when none contains it:

```
MarkingPeriod, MPStart, MPEnd, MPSource, MPCoveragePercent, MPTarget, MPCompleted,
MPAttempted, MPMinutes, MPOpeningBalance, MPMakeupApplied, MPAppliedToPeriod,
MPShortfall, MPSurplus, MPClosingBalance
```

Plus `ExportedAt`.

- `Granularity` is `month`, `week` or `day`.
- `PeriodStart` / `PeriodEnd` are ISO dates bounding that cell's period — the same for
  both on a day row. Sort or filter on these rather than on `Year`/`Month`, which only
  describe where the period *starts*.
- `PeriodLabel` is ALEKS's own header text (`12/01 - 12/31`, `12/13`).
- `DayOfWeek` is populated in day view.
- `Time` is as ALEKS prints it (`5h 26m`); `Minutes` is the same value as a number, for
  charting.
- Empty `Time`/`TopicsLearned` means ALEKS showed "No data" for that period — which is
  **different from zero**. The report does show a genuine `(0/0)` with a time against it
  when a student logged in but learned nothing.

### Data freshness

Every scraped row carries `ScrapedAt`. On top of that:

- The ledger and marking-period exports carry `OldestScrape` / `NewestScrape` per row,
  so you can see which figures are stale even within one export.
- The preview bar shows the scrape window for the dataset on screen.
- Every filename is stamped with the export date.

Re-scraping a period replaces that cell, so refreshing stale months is just a matter of
re-running them.

---

### Progress

A bar under the status line fills as the run proceeds, showing how many queries are
done, the percentage, how many are left and a time estimate from the average query so
far. It turns green when the run completes and red if it stops.

## Panel controls

- **Drag** the header to move the panel; the position is remembered across reloads.
- **⤢** resets it to the bottom-right corner.
- **▾ / ▸** collapses the whole panel to a single bar.
- Each **section heading** is a toggle. **Breakdown** and **Months** open by default;
  **Class**, **Run**, **Gradebook**, **Export**, **Display** and **Log** start closed.
  Every section remembers its own state.
- **◐ / ☀ / ☾** cycles the theme: Auto (follows your system), Light, Dark. The same
  choice is in the **Display** section. It is remembered across reloads.
- Click anywhere on the header to collapse; a genuine drag does not trigger that.

---

## If it breaks

ALEKS ships UI changes, and this script keys off their `data-testid` attributes. Every
selector is in one `SEL` object near the top of the file — that is the first place to
look.

| Symptom | Likely cause |
| --- | --- |
| *Could not find the ‹period› period button* | `data-testid` for the Day/Week/Month toggle changed. |
| *Failed to construct 'MouseEvent' … convert value to 'Window'* | Fixed in 2.2.0. The userscript sandbox hands the script a wrapped `window`, which `UIEventInit` rejects; the click options no longer pass `view`. |
| *The … calendar did not open* | The calendar icon button's `data-testid` changed. |
| *The … calendar would not reach ‹month›* | The popup header stopped reading as `December 2026`, or the Prev/Next Month buttons changed. |
| *Day cell … not found* | The day-cell testid no longer matches `Date.toDateString()`. |
| *Could not set the … date to …* | Both the calendar path and the typing fallback failed; the message reports what the field actually reads. |
| *No Apply button matched* | The filter dialog's confirm button is matched by a `-save-button` / `-apply-button` testid suffix, then by text. Set `applySelector` in the stored prefs to pin it. |
| *Column N shows month M but X was requested* | The table rendered a different range than asked. The script stops deliberately here rather than label data with the wrong month. Try 1 month per query. |
| *The table did not refresh with the requested period* | The report was still loading past the 40 s timeout; try the Slow pace. |
| *Columns span A–B but C–D was requested* | Week/day view returned a range more than 7 days off what was asked. |

### How the columns are read

All three views share one header shape. The first typography `<div>` is a label
(`Month Total`, `Sun`); the **second** is the date spec:

| View | Spec | Columns for a 1-month range |
| --- | --- | --- |
| Month | `12/01 - 12/31` | 1 |
| Week | `12/13 - 12/19` | ~4–5 |
| Day | `12/13` | ~28–31 |

Cells are joined to columns by their `headers="column-header-347"` attribute rather
than by position, so a range returning many columns parses in one pass.

**No year appears anywhere in the header.** Years are assigned by walking the columns in
order from the requested start date and incrementing whenever the month number goes
*backwards* — so `12/29, 12/30, 12/31, 01/01` bumps the year exactly once. A period that
itself straddles New Year (`12/27 - 01/02`) gets the later year on its end date.

### Why the date fields are awkward

The visible date fields are not `<input>` elements — they are `contenteditable`
`<span role="spinbutton">` nodes, and typing into them can move the display without
committing a selection. ALEKS only honours a date picked through the **calendar
popup**, so that is the primary path:

1. Click the calendar icon for that end of the range.
2. Read the popup header (`December 2026`) and click Previous/Next Month until it
   matches the target.
3. Click the day cell, then **Save**.

Each day cell carries an exact testid built from JavaScript's `Date.toDateString()`:

```
stm-class-tnt-date-picker-range-start-date-Tue Dec 01 2026
```

so the script computes the selector rather than searching the grid. One wrinkle: that
same testid also appears in the *neighbouring* month's grid as a greyed
`prev-next-month-date-cell`, so the code checks the header month first and prefers the
in-month cell.

After Save, the three spinbuttons' `aria-valuenow` attributes are read back to confirm
the date actually took. If it did not, the script falls back to typing digits into
those spinbuttons (year, then month, then day — changing the month clamps the day,
Dec 31 → Feb 28, and a leap-year Feb 29 depends on the year).

---

## Privacy

- Student names and figures stay in your browser's local storage and in CSVs you
  export yourself.
- The script makes no network requests of its own; the only one is the browser's own
  update check against the script URL.
- **Clear data** before handing the device to anyone else.

### This repo holds the script only

No student work belongs on GitHub, so `.gitignore` blocks every format an export
could take — `.csv`, `.tsv`, `.xlsx`, `.ods`, `.numbers`, saved `.html` report pages,
screenshots (`.png`, `.jpg`, `.pdf`), and `.json` storage dumps — along with
`scratch/`, `data/` and `exports/`. A stray `git add -A` cannot sweep a report into a
commit. Only the userscript and these docs are tracked.
