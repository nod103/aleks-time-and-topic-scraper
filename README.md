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

Below it is the **class list**: every class in the breadcrumb, each with its code,
student count, a tick box, and an editable name. Everything about *which* classes and
*what they are called* is in this one section — see [Naming classes](#naming-classes).

The Run section below is only for starting and stopping, so renaming a class never
means hunting through the section you press Scrape in.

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

A scrape **adds to** what is already stored, and overwrites any period it reads again.
That is what you want when you are adding a month, and wrong when you are redoing one.
**Start fresh** empties the scraped rows and keeps every setting — quota, month rules,
breakdown, export options, marking periods and your class names all survive. It asks
first and tells you the row count. It does not start a run; press Scrape when ready.

### Naming classes

Every class in the breadcrumb can be named from the one page, in the **Class**
section. Press **Find classes** once and each row becomes editable: type a name on it,
press Enter or click away, and it is stored against that class code. The name is what
appears in the `ClassName` column and in export file names.

You do not have to open a class to rename it, and you do not have to re-detect
afterwards. The name appears immediately in the list, in the Class section, in exported
file names, and in an open student report. Leave a row blank to fall back to whatever
ALEKS calls it.

The list itself is remembered, so it is still there — with your names on it — after a
reload. Press **Find classes** again only when your roster of classes actually changes.

### 6. Other classes

Several sections share the name "Algebra 1B", and the page URL is identical for all of
them, because the active class lives in server-side session state. The **class code** is
the only thing that tells them apart.

Press **Find classes** in the **Class** section and the panel reads the breadcrumb's
class list — each one with its code and student count. Tick the ones you want, then
press **Scrape selected** in **Run**:
the script switches class for you and waits for each to finish loading before reading
the table. **Scrape this class** still does just the one that's open.

If the page reloads mid-run it resumes where it stopped, and it checks the page's own
class code before every query, so a reload can't make it scrape the wrong section.

### 7. Gradebook: quota, which months count, marking periods

Set the **monthly quota** (32 by default). Deficits carry forward and are paid off
before anything counts toward the current month. Surpluses **do not** bank.

#### Which months count is yours, not the app's

Under the quota is a grid with every month of the school year. The app has no opinion
about which months are short:

- **Untick a month** and it is left out of the ledger entirely — no requirement, no row,
  no effect on the balance. If you don't start counting until September, untick August
  and the year begins clean: 32 topics in September means **zero** carried into October.
- **Type a number** for a month to give it its own requirement. Leave it blank and it
  uses the quota above.
- A month set to **0** requires nothing, but work done in it still pays off an earlier
  deficit — so a short month can be a catch-up month.

**Count every month** puts the whole grid back to the base quota.

#### A month still running is scored, and labelled

A month in progress is scored like any other: **Short** is how many topics are still
outstanding *right now*, and **Balance** is where the student would stand if the month
ended today. The month is marked `*`, the chart's axis shows how many days are left, and
the workbook's `MonthStatus` reads `in progress (5 days left)`.

Earlier versions held the shortfall at zero for an unfinished month. That was worse than
useless: a student opening December at −10 who had done 24 of 32 showed a balance of
**0**, which reads as "caught up" while 18 topics were still outstanding. The figures are
now always real and the caveat is reported beside them, not folded into them.

#### Worked example

Counting from September, base 32, with today in December:

| Month | Did | Needs | Makeup | Counted | Short | Balance |
| --- | --- | --- | --- | --- | --- | --- |
| Aug | 0 | *not counted* | — | — | — | 0 |
| Sep | 32 | 32 | 0 | 32 | 0 | 0 |
| Oct | 0 | 32 | 0 | 0 | 32 | −32 |
| Nov | 29 | 32 | 29 | 0 | 32 | −35 |
| Dec `*` | 0 | 32 | 0 | 0 | 32 | −35 |

November is the shape worth understanding: they did 29, but all 29 went to paying off
October, so nothing counted toward November itself and they're still short. December is
marked `*` because it hasn't ended — its 32 is still reachable.

#### Marking periods

One per line, `Name, end date` or `Name, start, end`:

```
MP1, 2026-09-08, 2026-11-07
MP2, 2027-01-26
```

A period's requirement is prorated from the quota by its length.

### 8. Student report

Pick a student in **Student report** and a window opens with everything about them in
one place:

- a chart of each month's **true** topic count against the quota line, with the part
  that was makeup shown separately and the carried deficit hanging below zero;
- the same figures as a table — Did, Makeup, Counted, Short, Over, Balance per month;
- **PDF**, **SVG** (vector, so it stays sharp and editable in Illustrator, Figma, Docs
  or Slides) and **CSV** for just that student. PDF opens a print window — choose
  *Save as PDF*. All three are named with the student's **initials**, never their name.

Every month is labelled with its count, **including the zeros** — a blank column and a
month with no work are different things, and the zeros are usually the ones you're
looking for. If short months carry their own quota, each month's dashed line sits at its
own requirement rather than one line across the chart.

Clicking any student's row in the export preview opens the same report.

**Step between students without closing it.** The header has `‹` and `›` buttons and a
position counter, and the left/right arrow keys do the same. It wraps at both ends, and
the panel's dropdown stays in step, so the two never disagree about who's selected.

The chart answers the question the spreadsheet makes you reconstruct: *they did 40 in
December, so why are they still behind?* The orange band is the eight that went to
paying off November, the blue is what actually counted, and the red bar below the line
is what still carries forward.

### 9. Export

**Scope** sits at the top and governs everything below it — all classes, or just this
one. Under it are two separate things:

**Everything, as a workbook.** `Download XLSX` writes every view, one tab each. The View
picker does not change it; the workbook always has the lot.

**One view at a time.** Pick a view, then `Preview` it in the panel or write it as a
`CSV`. This is the only place the View picker matters.

They are kept apart because having View sit beside the XLSX button implied it changed
what the workbook contained. It never did.

#### The four views, and what each is for

| View | Shape | Use it to |
| --- | --- | --- |
| **One row per student** | 1 line each, a column per month | See where everyone stands. Start here. |
| **Monthly detail** | 1 line per student per month | Explain a number — makeup, counted, short, balance. |
| **Pivot** | Students down, periods across | See **weeks or days**. The only view that can. |
| **Every record** | The raw scrape, nothing calculated | Run your own formulas. |

They are not the same data in different arrangements. Only the first two carry the
balance working; only the last two can show anything shorter than a month.

#### Workbook tabs, in order

| Tab | What's on it |
| --- | --- |
| **Info** | First, because it says what the rest of the file is: when it was taken, the scrape window, the quota and any short-month overrides, and the marking periods. |
| **Summary by student** | **One row per student** — totals, final balance, and a column per month. This is the tab to read. |
| **Monthly detail** | One row per student per month, with the full working: makeup, counted, short, balance. |
| **Pivot day / week / month** | One tab per granularity you actually scraped, so week and month sit in the same file. |
| **Marking periods** | Only if you've defined any. |
| **Every record** | Last, because it's the raw material: exactly what was read off the table, nothing added. |

Files are named `YYYY-MM-DD-{Class}-{Item}`, e.g. `2026-12-27-Period-4-Workbook.xlsx`.
Student downloads use **initials**, never the name: `2026-12-27-Period-4-Report-ADM.pdf`.

### What every column means

**Summary by student** — one row each:

| Column | Meaning |
| --- | --- |
| `MonthsWithData` | How many months were actually scraped for this student. |
| `TopicsCompleted` | The true total they did across those months. |
| `TopicsRequired` | The quotas for those months added up, short months included. |
| `FinalBalance` | Where they stand after the last month. Negative is behind. |
| `Standing` | "Behind" or "On track" — `FinalBalance` in words. |
| `Did <month>` | The true number completed that month. |
| `Balance <month>` | What they were carrying at the end of that month. |

**Monthly detail** — the working behind each month:

| Column | Meaning |
| --- | --- |
| `TopicsCompleted` | The true number done that month. Not capped. |
| `TopicsRequired` | What *that* month required, after your grid. |
| `MonthStatus` | `complete`, or `in progress (N days left)` for a month that hasn't ended. The figures are real either way. |
| `OpeningBalance` | What they carried in. Negative is a deficit. |
| `CountedAsMakeup` | How much of this month's work went to paying off that deficit. |
| `CountedTowardThisMonth` | What was left over and counted for the month itself, capped at the requirement. |
| `StillShortThisMonth` | Requirement minus what counted. |
| `AboveRequirement` | Work beyond the requirement. Recorded, but it does **not** bank. |
| `ClosingBalance` | What carries into next month. |
| `FiguresFrom` | Where the monthly figure came from: `month` if ALEKS gave a month total, or `day (N days)` if it was summed from daily rows. Week rows are never used — ALEKS aligns weeks to Sunday, so they straddle months. |
| `LastScraped` | When this month's figures were last read. |

**Marking periods** — same ledger over a custom date range:

| Column | Meaning |
| --- | --- |
| `TopicsRequired` | The period's requirement, prorated from the quota by its length. (This was called `Target`.) |
| `DaysCovered` / `PercentCovered` | How much of the period the scraped rows actually span. A low percentage means the figures are partial — scrape the missing months. |
| `FiguresFrom` | Which rows were used: day rows first, then month rows, then week rows, and only when fully inside the period. |

**Every record** — the scraped cells only: class, student, the period's start/end and
label, time, minutes, topics learned and attempted, and when it was scraped. The ledger
used to be repeated onto every one of these rows; it isn't any more, because the same
monthly figure echoed across thirty daily rows reads like thirty different numbers.

### Timestamps

`ScrapedAt`, `LastScraped` and `ExportedAt` are written as `YYYY-MM-DD HH:MM AM/PM` in
your own local time. ISO is still what's stored internally, so comparisons stay exact.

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

It is hidden when nothing is running. The job counters are saved so an interrupted run
can resume after a reload, but a run that **finished** has nothing to resume — so on a
fresh page its counters are retired, and the bar does not greet you with
*"3 of 3 done"* before you have run anything. A run still in progress keeps its
counters and its bar, which is how resume shows progress.

## Panel controls

- **Drag** the header to move the panel; the position is remembered across reloads.
- **⤢** resets it to the bottom-right corner.
- **▾ / ▸** collapses the whole panel to a single bar.
- Each **section heading** is a toggle. **Breakdown** and **Months** open by default;
  **Class**, **Run**, **Gradebook**, **Export**, **Display** and **Log** start closed.
  Every section remembers its own state.
- **Class** holds the class list, naming and detection. **Run** holds only Pace,
  Months per query, Scrape, Stop and Start fresh.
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
- **Start fresh** (in Run) before handing the device to anyone else — it deletes
  every scraped row and keeps only your settings.

### This repo holds the script only

No student work belongs on GitHub, so `.gitignore` blocks every format an export
could take — `.csv`, `.tsv`, `.xlsx`, `.ods`, `.numbers`, saved `.html` report pages,
screenshots (`.png`, `.jpg`, `.pdf`), and `.json` storage dumps — along with
`scratch/`, `data/` and `exports/`. A stray `git add -A` cannot sweep a report into a
commit. Only the userscript and these docs are tracked.

---

## Development

```
node --check aleks-time-and-topic-scraper.user.js
node tools/smoke-panel.js aleks-time-and-topic-scraper.user.js
```

`node --check` only parses. An undefined reference is perfectly valid syntax, which is
how a `monthRules is not defined` once reached a release and crashed the panel on every
page load. `tools/smoke-panel.js` runs the real script against a stub DOM so the
top-level paths actually execute, then asserts where each control ended up — that the
class list is in **Class** and not **Run**, that **Start fresh** is in **Run**, and that
the progress bar is hidden when nothing is running.

It holds no student data and talks to nothing. `SEED_FINISHED=1` puts a finished run in
storage (the bar must stay hidden); `SEED_ACTIVE=1` makes it an active one (the bar must
show, because that run resumes).
