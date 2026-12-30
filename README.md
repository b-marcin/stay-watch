# Stay Watch

Stay Watch checks one hotel's prices on a schedule, emails you when a stay is priced under the limit you set, and publishes a small dashboard. The hotel's name and booking link stay in GitHub secrets. They are not written into this repository.

## Edit what to watch

Searches and tracked trips are edited on the dashboard. One-time setup is a fine-grained GitHub token with **Contents: read and write** on this repository only, pasted into the dashboard's settings. To save the booking slug in a browser, open `https://<owner>.github.io/<repo>/#slug=your-slug` once; the part after `#` is never sent to the server, and the dashboard removes it from the address bar and says when the saved slug changed. Don't post that link publicly.

**Add search** opens a separate draft. Check the possible stay count before saving. To turn off an existing email alert, clear the whole-stay limit and save. New or adjusted dates and required nights must allow at least one stay. Cancel discards it without writing to GitHub. Save commits one change to `docs/config.json`. If two people change different fields, the dashboard merges them. If a field conflicts or another editor removed an alert you were changing, the dashboard keeps your draft open. Copy any edits you want to keep before reloading.

You can also edit `docs/config.json` directly. A commit to that file on `main` requests a scan. The dashboard shows **Awaiting scan** until it can verify a result for the saved settings. It checks every 20 seconds for up to 10 minutes, then checks again when you return to the tab. Tracking or untracking a stay keeps the current prices on screen during that wait. Changing a search hides them. GitHub Actions and Pages can both be delayed.

In **Stays**, **Top** shows just the cheapest priced dates up to your list limit. **Alert matches** uses every required alert filter. **All** includes sold-out dates. The choices appear when they change which dates you see. Opening history from the calendar reveals a hidden stay automatically.

A search name is optional. Leave it null and the scan names the search from its dates, for example `1 Dec – 8 Dec`.

`must_include` of `["sat"]` keeps stays that cover Saturday night (Friday to Sunday, and Saturday to Monday, when the stay is 2 nights). `top` of `3` lists the three cheapest. `top` of `null` lists every stay. Add `offers` or `rooms` to keep names that contain that text.

`docs/config.json` is version 2. A search can set `alert`. `under` is the whole-stay price in whole PLN, and a stay is emailed only when its price is strictly under that. `again_cheaper_by` (whole PLN, default 0) is how much cheaper that same stay must be before it is emailed again. `require.recent_low`, `require.discounted`, and `require.drop_pct` are optional extra filters. They never cause a stay at or above `under` to be emailed. Leave `alert` null, or omit it, and that search sends no mail. The scanner remembers the last emailed price in `alerts_sent` as `{search id: {stay key: price in grosze}}`.

Click a date in the price calendar to see that stay's total, terms and booking action beside it. **History & nearby dates** opens its chart in the list. For a sold-out stay the link says **Price history**. The calendar runs from green (good deal) through yellow and orange to red (expensive). Green means below your limit, or within 10% of the cheapest stay when no limit is set. The colour compares only the price. **Alert match** also checks every required filter. The scanner can retry an earlier failed delivery even when the latest scan has no new drop.

Open a priced stay in the list, or choose **History & nearby dates** beside the calendar, to see nearby savings below its price history. The dashboard looks up to seven days either way in the same search for a lower total with the same listed room, meals, offer and cancellation. A farther date appears only if it costs less than every nearer one. Earlier and later dates are listed separately. The scan keeps only each date's cheapest offer, so a matching offer that isn't the cheapest won't appear. **Compare** opens both stays side by side and doesn't change tracking or alerts.

On the price calendar, Tab enters once. Up and Down move through dates, Left and Right move by weekday, and Home and End go to the first and last dates. Press Enter or Space to pick. On a phone, **View stay** opens the selected details. From a comparison, **View stay A** and **View stay B** take you to that stay without changing tracking.

Tracking records a stay's first price and lowest observed price since tracking began. Tracked trips do not send email. If you use promo codes, reapply them on the booking site and verify the total before booking. Booking links carry dates and occupancy only.

Choose **Set up booking link** below **Copy dates** to enter a hotel ID on this device. **GitHub editing** is separate and enables changes to searches or tracking. **Test access** checks whether GitHub can read the configuration. **Connect** verifies the repository before saving the settings in this browser. The first save of an actual change checks write access. If GitHub denies access, you can still view published prices for the same repository.

The watch list, promo codes and data files are public. Keep credentials and private discounts out of the config.

## Secrets

Set these Actions secrets in the repository settings. Both the scan and the public file check require a slug and at least one explicit nonblank name stem.

- `HOTEL_SLUG` — the hotel's id in the booking URL
- `HOTEL_NAME_TERMS` — comma-separated stems to strip from the public dashboard. Enter the shortest distinctive stem of each name word, not a full grammatical ending. The stem matches the rest of that word, in any case, and a multi-word name still matches when the words are split by an odd space. For Example Lodge in Exampletown, use `Example,Lodge,Examplet`
- `SMTP_USER` — the Gmail address that sends mail
- `SMTP_PASSWORD` — a Gmail app password
- `ALERT_TO` — optional; defaults to `SMTP_USER`

## Schedule and a one-off search

The schedule asks for a run at minute 17 of every hour, because GitHub drops many scheduled runs. A run that starts within two and a half hours of the last attempt stops without scanning, so prices are checked about every three hours at most. A config change or a manual run always scans. Scans and one-off searches share a queue so they use the booking feed one at a time.

On a phone: open the repository, tap Actions, open Scan, tap Run workflow, leave mode on `scan`.

For a one-off search, choose mode `search` and fill in the dates. That run emails the result and does not change the dashboard.

## Dashboard

In Settings, then Pages, set the source to the main branch and the folder `/docs`. The page loads local JavaScript modules and a stylesheet. Serve the whole `docs` directory over HTTPS or localhost. Connected reads use one GitHub commit. A connection can fall back to the public site only when the page address identifies the same repository.

A suspected feed outage keeps the last successful prices and displays an unavailable warning. An explicit zero-room response remains a valid sold-out observation. A missing or mismatched history file hides the chart until a verified copy is available.

## Delivery and recovery

Actions records a pending delivery in Git before contacting the mail server. A confirmed submission updates the remembered price. A definite rejection leaves the message eligible for retry. If the connection drops during submission or the runner stops before saving the receipt, the scanner suppresses automatic replay to avoid duplicate mail. A notice can be missed if the runner stopped before submitting it.

Check the mailbox and workflow log before clearing an uncertain delivery. The [data schema](docs/data/SCHEMA.md) describes the records. After three consecutive scan failures, the scanner attempts an outage notice. A successful scan after that requests a recovery notice. A failed price email does not turn a successful scan into an outage.

The local scanner stages each scan before publishing it. Run one scanner per data directory. After an interruption, leave `.docs-scan-rollback` in place. The next scan restores the previous generation before computing new prices.

## Run it on your machine

Python 3.12. No packages are required to scan. Tests need pytest (`python -m pip install pytest`).

Run the Python tests with `python -m pytest -q`. Dashboard tests need Node.js 24 and run with `node --test tests/*.test.cjs`. Both suites run in CI.

Windows Command Prompt:

```
set HOTEL_SLUG=your-slug
set HOTEL_NAME_TERMS=Example,Lodge,Examplet
set SMTP_USER=you@gmail.com
set SMTP_PASSWORD=app-password
set DRY_RUN=1
python -m stay_watch search --from 2027-01-08 --to 2027-01-12 --email
```

PowerShell:

```
$env:HOTEL_SLUG = "your-slug"
$env:HOTEL_NAME_TERMS = "Example,Lodge,Examplet"
$env:DRY_RUN = "1"
python -m stay_watch search --from 2027-01-08 --to 2027-01-12
```

`DRY_RUN=1` prints the email without recording acceptance. A scan still updates the dashboard and price history. Use a disposable `--docs` directory to leave live data untouched. For an offline scan, use `--fixtures tests/fixtures` together with `DRY_RUN=1`.

## If the schedule stops

The dashboard marks the last successful observation stale after seven hours and refreshes when the tab becomes visible. A job that never starts cannot increment the failure counter. Check the Actions tab for missing or disabled runs. If you need a guaranteed warning, monitor the age of `scanned_at` in the published `data/latest.json` from an independent scheduler.
