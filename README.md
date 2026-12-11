# boes-crm

## Pipeline

There is one pipeline: projects on the Pipeline board. Bid details are fields on the project and are stored in `deals.extra` (`bidNumber`, `dueDate`, `submitHow`, `trelloUrl`). Other keys already in `extra`, such as `rfpStatus`, `rfpTag`, and `source`, stay there.

`Closed Lost` can also store a lost reason on the real column `deals.lost_reason` (`submitted_lost`, `passed`, or null). It is not copied into `extra`. The app clears it when the stage is no longer `Closed Lost`.

Run `supabase/migrations/20261129200000_deals_lost_reason.sql` in the Supabase SQL editor before merging. Nothing in this repo applies that file. If the column is missing, saving a project fails.

## Invoices

The Invoices section creates, imports, prints, and tracks invoices. Line items, bill-to details, linked jobs, payments, and write-offs are stored in `invoices.extra`. A payment or write-off posted to a job reuses the existing `job_payments` or `job_write_offs` row when the amount already matches, so reports count that money once.

Run `supabase/phase3_invoices.sql` in the Supabase SQL editor. Nothing in this repo applies that file. The app can save invoices before that script runs when `invoices.extra` already exists. The script adds the mirrored columns, indexes, team-only row security, and an `audit_log` trigger. It does not insert rows. The app does not delete invoice rows.

## Trello stage sync

`.github/workflows/trello-sync.yml` runs every 15 minutes and can be started from the Actions tab. It reads open lists and cards on the Trello board Bid Pipeline (`uuUJprLL`) and updates the matching `deals` row. Choose **dry run** on that manual run to log what would change without writing.

List names match case-insensitively, after trimming. A list name that contains the phrase counts. If the name contains phrases for two different stages, those cards are skipped. Renaming a Trello list so it no longer contains the phrase breaks that mapping, and cards on the list are skipped.

| Phrase in the Trello list name | `deals.stage` |
| --- | --- |
| New to Review | Prospect |
| Go Bid | Qualified |
| Proposal in Progress | Proposal |
| Final Review | Negotiation |
| Submitted | Negotiation |
| Lost Bids | Closed Lost |

A card matches a deal when the card short link equals the short link in `deals.extra.trelloUrl` (the card `url` or `shortUrl`). If none do, the card name must equal `deals.title` after trimming, ignoring case. No match, or more than one deal, is skipped. Archived rows are ignored.

The sync writes a stage only when it differs. It sets `stage_entered_at` and `updated_at` the same way the app does on a move. Leaving `Closed Lost` sets `lost_reason` to null, which requires the column above. Moving into `Closed Lost` leaves `lost_reason` unchanged. It does not create or delete deals, and it does not change `value`, `extra`, or any other column. Deals that are Closed Won are left alone: `stage` `Closed Won`, `won_hold` true, or the holding row the app writes for a win (`board` `production`, stage `New Contracts`). `won_hold` stays set through Execution, so those jobs are skipped too.

Action logs are public. The job prints counts and stage transitions by deal id only. It uses the `TRELLO_KEY`, `TRELLO_TOKEN`, `SYNC_EMAIL`, and `SYNC_PASSWORD` repository secrets.

## RFP Pipeline (Live)

That read-only view is retired. `index.html` no longer loads `rfp-sync.js`. The file is still in the repo.

The Supabase table `pipeline_status` is kept as an archive. The migration is `supabase/migrations/20261125223000_pipeline_status.sql`. The app does not read, write, or delete that table.

`pipeline-status.json` is gitignored. Do not commit it.
