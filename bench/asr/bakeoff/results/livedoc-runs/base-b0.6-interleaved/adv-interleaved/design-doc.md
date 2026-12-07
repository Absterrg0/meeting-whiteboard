# Engineering notebooks document rendering: design review

Reviewing document rendering for engineering notebooks, covering tenancy, exports and deployment.

> **Status at 00:08:14:** 14 decisions (2 tentative) · 4 open questions · 5 action items

## Summary

Notebook exports run asynchronously: the Export API enqueues jobs on a durable RabbitMQ queue, and Kubernetes PDF workers render them into a regional S3-compatible store that clients download through the API. Tenants get a separate schema per organization in one database, and workers read from the primary for now. Open: whether workers should use a replica, and how authentication integrates with tenancy and exports.

## Requirements and constraints

**Goals**

- The service must meet 99.9 percent monthly availability. _(00:00:29)_
- Exporting a 200-page notebook must complete in under 30 seconds. _(00:00:29)_

**Non-goals**

- Identity provider and auth migration are deferred; current auth is unchanged and is kept out of the target diagram. _(00:09:02)_

## Architecture

```mermaid
flowchart LR
  n_cmp_export_queue[/"RabbitMQ export queue"/]
  n_cmp_pdf_render_worker[["PDF rendering worker"]]
  n_cmp_export_api["Export API service"]
  n_cmp_object_storage[("S3-compatible object store")]
  n_cmp_kubernetes_cluster{{"Kubernetes cluster"}}
  n_cmp_client(["Notebook client"])
  n_cmp_database_backup_archive[("Database backup archive")]
  n_cmp_tenant_database[("Per-organization schema database")]
  n_cmp_dead_letter_queue[/"Dead-letter queue"/]
  n_cmp_export_queue -->|"dispatch export job"| n_cmp_pdf_render_worker
  n_cmp_export_api -->|"enqueue export job"| n_cmp_export_queue
  n_cmp_pdf_render_worker -->|"write PDF"| n_cmp_object_storage
  n_cmp_client -->|"download export"| n_cmp_export_api
  n_cmp_export_api -->|"stream export"| n_cmp_object_storage
  n_cmp_pdf_render_worker -->|"read notebook rows"| n_cmp_tenant_database
  n_cmp_tenant_database -->|"archive snapshots and WAL"| n_cmp_database_backup_archive
  n_cmp_export_queue -->|"dead-letter failed jobs"| n_cmp_dead_letter_queue
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **RabbitMQ export queue**: Durable single queue holding export jobs so HTTP requests do not wait on rendering.
- **PDF rendering worker**: Kubernetes worker that renders notebooks to PDF from queued export jobs.
- **Export API service**: Accepts export requests, returns a job id, and streams downloads after session checks.
- **S3-compatible object store**: Regional object store holding rendered PDF exports for seven days.
- **Kubernetes cluster**: Existing cluster hosting export workers as a deployment separate from the API.
- **Notebook client**: Requests notebook exports and downloads rendered PDFs through the API.
- **Database backup archive**: Stores daily encrypted snapshots and WAL archive for database recovery.
- **Per-organization schema database**: One database with a separate schema per organization, plus migration tooling.
- **Dead-letter queue**: Holds render jobs that failed after three retries.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Today the system uses a single shared database. This is the current state, not the target design. _(00:00:51)_
- Note: Export authentication currently uses existing session tokens, and this is not changing. _(00:08:40)_

### Tenancy · decided

**Tenancy v1: separate schema per organization with migration tooling.** For v1, each organization gets its own database schema, supported by migration tooling. Why: clearer tenant boundaries; RLS policies are hard to audit across every table. _(00:10:42)_

- Note: Each export job carries the organization ID; the worker selects that organization's database schema from it before reading notebook rows. The queue design is unchanged. _(00:05:06, updated 00:11:26)_
- Note: The security review found RLS policies are hard to audit across every table. _(00:10:14)_
- Action: **Sana**: Sana writes the threat model for the schema-per-organization tenancy, due next Wednesday. (due next Wednesday)
- Action: **Eli**: Eli owns the migration review for the schema-per-organization tenancy. (due Friday)
- Settled: The security review found RLS policies hard to audit across every table; the team chose a separate schema per organization for v1. _(00:02:10, updated 00:10:59)_
- Settled: RLS covers background workers only if the worker sets the organization context from the durable job before reading notebook rows. _(00:04:58, updated 00:05:06)_
- Considered: ~~Tenancy: separate schema per organization~~, rejected at 00:02:10: Shared tables with RLS preferred instead.
- Replaced: ~~Tenancy: shared tables with organization_id and row-level security~~ by "Tenancy v1: separate schema per organization with migration tooling" at 00:10:42: clearer tenant boundaries; RLS policies are hard to audit across every table.

### Export pipeline · decided

**Exports: worker queue for PDF rendering.** Workers consume export jobs from the queue and render PDFs into object storage; the API returns a job id so HTTP requests do not stay open during rendering. Why: keeps HTTP from holding PDF render open. _(00:02:31, updated 00:03:24)_

### Export queue tech · decided

**Export queue: existing RabbitMQ.** Export jobs go through the existing RabbitMQ, which is operated by the platform team. Why: durable jobs matter; already operated by platform. _(00:03:02, updated 00:03:24)_

- Considered: ~~Export queue: existing Redis queue~~, rejected at 00:03:02: Best effort only; durable jobs matter.

### Export link expiry · decided

**Export download: signed URL valid 24 hours plus user auth.** A 24-hour link identifies the export, and downloading requires user authentication. There are no public bearer links. Why: links can be forwarded, so a signed URL alone is not enough. _(00:03:47, updated 00:09:50)_

### Export file retention · decided

**Export file retention: seven days.** Rendered export files are retained for seven days to allow retry. Why: allows retry. _(00:03:51)_

### Export storage · decided

**Export storage: S3-compatible object store per region.** Rendered exports are stored in an S3-compatible object store in each region. _(00:04:16)_

### Worker deployment · decided

**Workers deployed on Kubernetes.** Export workers run on the existing Kubernetes cluster, as a deployment separate from the API. One shared worker pool serves all organizations, each isolated in its own database schema. _(00:04:35, updated 00:11:40)_

### Database backups · decided

**Backups: daily snapshot plus WAL archive.** The database is backed up with a daily snapshot of the whole regional database plus WAL archive, not per schema. Snapshots are encrypted, and restores are tested quarterly; the restore test includes restoring a single organization schema, not just the full database. _(00:06:05, updated 00:21:03)_

- Note: Recovery point objective is one hour and recovery time objective is four hours. _(00:06:18)_
- Action: **Victor**: Victor documents the database restore runbook, including a test that restores a single organization schema. (due Friday)

### Worker read source · tentative

**Export workers read from primary for now.** For now, export workers read from the primary database; no replica decision has been made. Why: avoids replica lag omitting fresh edits. _(00:07:16)_

- Open: Reading from a replica risks exports missing recent edits due to replica lag; undecided whether workers should use the replica. _(00:07:00)_
- Considered: ~~Export workers read from a replica~~, rejected at 00:07:16: Overtaken by decision to keep reads on primary for now (replica lag may omit fresh edits).

### Queue partitioning · decided

**Single durable export queue with org and notebook IDs.** One durable queue serves all organizations; each message carries the organization ID and notebook ID. _(00:07:40)_

- Note: Export job scheduling must be fair so one organization cannot starve others. _(00:07:53)_
- Action: **Unassigned**: Instrument the export queue to verify fair scheduling across organizations. Victor declined it for this sprint; unassigned.
- Considered: ~~Export queue split by organization~~, rejected at 00:07:40: Single durable queue used instead.

### Authentication · open

_How does authentication work for tenancy and exports?_

- Open: Authentication is not ready yet; how it integrates with tenancy and exports is unresolved. _(00:08:14)_
- Open: Identity provider migration is deferred to the next meeting and not decided today. _(00:08:22)_

### Download path · decided

**Download: API validates session and streams from object storage.** On download, the API validates the user session and then streams the file from object storage. _(00:09:34, updated 00:09:50)_

### Export worker concurrency · tentative

**Export worker concurrency: 12 per region.** Export worker concurrency starts at 12 per region and will be tuned after a load test. _(00:13:17)_

- Open: Whether to autoscale export workers is decided after the load test benchmark. Until then, concurrency stays at the tentative 12 per region with no autoscaler. _(00:24:45)_
- Note: An autoscaler for export workers is not added now; worker concurrency is a fixed starting value tuned after the load test. _(00:13:44)_
- Action: **Sana**: Sana runs the export load test (benchmark), used to tune worker concurrency. Eli handed it off because he has the migration review. (due next Tuesday)

### Export failures · decided

**Export failures: 3 retries then dead-letter queue.** Failed render jobs stay in RabbitMQ for three retries, then move to a dead-letter queue and alert on-call. This stays within the single queue setup, with no new service. _(00:17:08, updated 00:18:02)_

### Schema migrations · decided

**Schema migrations: shared versioned package, API deploys before workers.** The API and export workers use the same versioned schema migration package. Deployment order is API first, then workers. _(00:19:15)_

## Open questions

- **Replica lag may omit fresh edits in exports** (Worker read source): Reading from a replica risks exports missing recent edits due to replica lag; undecided whether workers should use the replica. _(00:07:00)_
- **Authentication not ready** (Authentication): Authentication is not ready yet; how it integrates with tenancy and exports is unresolved. _(00:08:14)_
- **Identity provider migration** (Authentication): Identity provider migration is deferred to the next meeting and not decided today. _(00:08:22)_
- **Autoscaling export workers** (Export worker concurrency): Whether to autoscale export workers is decided after the load test benchmark. Until then, concurrency stays at the tentative 12 per region with no autoscaler. _(00:24:45)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Sana | Sana writes the threat model for the schema-per-organization tenancy, due next Wednesday. | next Wednesday | 00:05:21 |
| Victor | Victor documents the database restore runbook, including a test that restores a single organization schema. | Friday | 00:14:12 |
| Sana | Sana runs the export load test (benchmark), used to tune worker concurrency. Eli handed it off because he has the migration review. | next Tuesday | 00:14:26 |
| Eli | Eli owns the migration review for the schema-per-organization tenancy. | Friday | 00:14:50 |
| Unassigned | Instrument the export queue to verify fair scheduling across organizations. Victor declined it for this sprint; unassigned. | — | 00:15:09 |

## Changelog

- `00:01:53` Updated "Tenancy: shared tables with organization_id and row-level security" (detail: "Tenants share tables, with organization_id on every row and database row-level security enforcing isolation." → "Tenants share tables, with organization_id on every row and database row-level security enforcing isolation on every query."; reason: — → easier migrations when every query uses RLS). Reason: Victor noted a benefit of this option
- `00:02:10` Updated "Tenancy: shared tables with organization_id and row-level security" (status: proposed → tentative). Reason: Tentatively chosen, pending security review
- `00:02:10` Updated "Tenancy: separate schema per organization" (status: proposed → rejected). Reason: Shared tables with RLS preferred instead
- `00:03:02` Updated "Export queue: existing Redis queue" (status: proposed → rejected). Reason: Best effort only; durable jobs matter
- `00:03:24` Updated "Export queue: existing RabbitMQ" (status: proposed → accepted; confidence: low → high). Reason: agreed by the team
- `00:03:24` Updated "Exports: worker queue for PDF rendering" (detail: "Exports are processed by workers via a queue, so HTTP requests do not stay open during PDF rendering." → "Workers consume export jobs from the queue and render PDFs into object storage; the API returns a job id so HTTP requests do not stay open during rendering."; status: proposed → accepted). Reason: agreed by the team
- `00:03:51` Updated "Export download: signed URL valid 24 hours" (title: Export download link expires after 24 hours → Export download: signed URL valid 24 hours; detail: "Export download links expire after 24 hours." → "Exports are downloaded via a signed URL valid for 24 hours."; status: proposed → accepted). Reason: agreed by the team
- `00:04:40` Updated "Workers deployed on Kubernetes" (detail: "Export workers run in Kubernetes." → "Export workers run on the existing Kubernetes cluster, as a deployment separate from the API."; status: proposed → accepted). Reason: agreed by the team
- `00:05:06` Updated "Does RLS cover background workers?" (detail: "Unresolved whether row-level security also applies to background workers' database access." → "RLS covers background workers only if the worker sets the organization context from the durable job before reading notebook rows."; status: open → resolved). Reason: Victor stated the condition under which RLS applies to workers
- `00:05:43` Updated "Write threat model for shared-table tenancy" (due: — → next Wednesday). Reason: Due date set
- `00:06:33` Updated "Backups: daily snapshot plus WAL archive" (detail: "The database is backed up with a daily snapshot plus WAL archive." → "The database is backed up with a daily snapshot plus WAL archive. Snapshots are encrypted, and restores are tested quarterly."; status: proposed → accepted). Reason: agreed by the team
- `00:07:40` Updated "Export queue split by organization" (status: proposed → rejected). Reason: Single durable queue used instead
- `00:07:53` Confirmed "Single durable export queue with org and notebook IDs".
- `00:09:20` Updated "Export download: signed URL valid 24 hours plus user auth" (title: Export download: signed URL valid 24 hours → Export download: signed URL valid 24 hours plus user auth; detail: "Exports are downloaded via a signed URL valid for 24 hours." → "Exports are downloaded via a signed URL valid for 24 hours, and the download also requires user authentication."; reason: — → links can be forwarded, so a signed URL alone is not enough). Reason: Link forwarding risk: user auth now required on download
- `00:09:50` Updated "Export download: signed URL valid 24 hours plus user auth" (detail: "Exports are downloaded via a signed URL valid for 24 hours, and the download also requires user authentication." → "A 24-hour link identifies the export, and downloading requires user authentication. There are no public bearer links."). Reason: agreed by the team
- `00:09:50` Updated "Download: API validates session and streams from object storage" (status: proposed → accepted; confidence: high → low). Reason: Built on by the team when accepting authenticated downloads
- `00:09:50` Confirmed "Download: API validates session and streams from object storage".
- `00:04:16` Confirmed "Export storage: S3-compatible object store per region".
- `00:07:16` Updated "Export workers read from a replica" (status: proposed → rejected). Reason: Overtaken by decision to keep reads on primary for now (replica lag may omit fresh edits).
- `00:10:59` Updated "Security review of RLS tenancy" (detail: "The shared-tables-plus-RLS tenancy choice requires a security review before it is final." → "The security review found RLS policies hard to audit across every table; the team chose a separate schema per organization for v1."; status: open → resolved). Reason: Review outcome led to schema-per-org decision
- `00:10:59` Updated "Write threat model for shared-table tenancy" (status: open → dropped). Reason: Shared-table RLS option rejected, so the threat model is no longer needed
- `00:11:26` Updated "Workers select org schema from job's org ID" (title: Workers set org context from job before reading rows → Workers select org schema from job's org ID; detail: "Export workers must set the organization context from the durable job before reading notebook rows, so RLS applies." → "Each export job carries the organization ID; the worker selects that organization's database schema from it before reading notebook rows. The queue design is unchanged."). Reason: Schema-per-org replaced RLS, so workers pick the schema from the job's org ID
- `00:11:40` Updated "Workers deployed on Kubernetes" (detail: "Export workers run on the existing Kubernetes cluster, as a deployment separate from the API." → "Export workers run on the existing Kubernetes cluster, as a deployment separate from the API. One shared worker pool serves all organizations, each isolated in its own database schema."). Reason: Component note updated: same worker pool, isolated schemas
- `00:12:03` Updated "Backups: daily snapshot plus WAL archive" (detail: "The database is backed up with a daily snapshot plus WAL archive. Snapshots are encrypted, and restores are tested quarterly." → "The database is backed up with a daily snapshot of the whole regional database plus WAL archive, not per schema. Snapshots are encrypted, and restores are tested quarterly. Restore tooling to select a single schema can come later."). Reason: Clarified backup granularity under schema-per-org
- `00:14:02` Updated "Write threat model for schema-per-org tenancy" (title: Write threat model for shared-table tenancy → Write threat model for schema-per-org tenancy; detail: "Sana writes the threat model for the shared-tables-plus-RLS tenancy option, including org context enforcement in each job." → "Sana writes the threat model for the schema-per-organization tenancy, due next Wednesday."; status: dropped → open; confidence: high → low). Reason: Sana reaffirmed she owns the threat model; reopened
- `00:14:40` Updated "Run export load test" (detail: "Eli runs the export load test, used to tune worker concurrency." → "Sana runs the export load test (benchmark), used to tune worker concurrency. Eli handed it off because he has the migration review."; owner: Eli → Sana). Reason: Sana took over the benchmark; Eli has migration review
- `00:18:02` Updated "Export failures: 3 retries then dead-letter queue" (detail: "Failed render jobs stay in RabbitMQ for three retries, then move to a dead-letter queue." → "Failed render jobs stay in RabbitMQ for three retries, then move to a dead-letter queue and alert on-call. This stays within the single queue setup, with no new service."; status: proposed → accepted; confidence: low → high). Reason: Agreed by the team
- `00:13:44` Updated "No autoscaler for export workers for now" (topic: top-worker-concurrency → top-export-worker-concurrency; confidence: low → high). Reason: Same question as worker concurrency; consolidate topics
- `00:14:50` Updated "Run export load test" (topic: top-worker-concurrency → top-export-worker-concurrency). Reason: Same question as worker concurrency; consolidate topics
- `00:14:02` Confirmed "Write threat model for schema-per-org tenancy".
- `00:21:03` Updated "Backups: daily snapshot plus WAL archive" (detail: "The database is backed up with a daily snapshot of the whole regional database plus WAL archive, not per schema. Snapshots are encrypted, and restores are tested quarterly. Restore tooling to select a single schema can come later." → "The database is backed up with a daily snapshot of the whole regional database plus WAL archive, not per schema. Snapshots are encrypted, and restores are tested quarterly; the restore test includes restoring a single organization schema, not just the full database."; confidence: high → low). Reason: Victor asked that the restore test cover selecting one organization schema
- `00:22:10` Confirmed "Backups: daily snapshot plus WAL archive".
- `00:22:10` Updated "Document restore runbook" (detail: "Victor documents the database restore runbook." → "Victor documents the database restore runbook, including a test that restores a single organization schema."). Reason: Single-schema restore added to the runbook scope
- `00:08:14` Confirmed "Authentication not ready".
