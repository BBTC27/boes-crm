# boes-crm

## Pipeline

There is one pipeline: projects on the Pipeline board. Bid details are fields on the project and are stored in `deals.extra` (`bidNumber`, `dueDate`, `submitHow`, `trelloUrl`). Other keys already in `extra`, such as `rfpStatus`, `rfpTag`, and `source`, stay there.

## RFP Pipeline (Live)

That read-only view is retired. `index.html` no longer loads `rfp-sync.js`. The file is still in the repo.

The Supabase table `pipeline_status` is kept as an archive. The migration is `supabase/migrations/20261125223000_pipeline_status.sql`. The app does not read, write, or delete that table.

`pipeline-status.json` is gitignored. Do not commit it.
