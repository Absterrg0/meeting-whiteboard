# Document rendering for engineering notebooks: design

Designing the target architecture for rendering documents for engineering notebooks, covering tenancy, exports and deployment.

> **Status at 00:25:09:** 14 decisions (2 tentative) · 2 open questions · 5 action items · 1 to confirm

## Summary

Engineering notebook PDFs are rendered asynchronously: the Notebook API enqueues export jobs on one durable RabbitMQ queue, and a shared Kubernetes worker pool selects each organization's schema and renders PDFs into S3-compatible storage. Organizations get separate schemas for v1, with API-first shared migrations, encrypted backups and a dead-letter queue after three retries. Replica reads, worker autoscaling and the identity provider migration remain open.

## Requirements and constraints

**Goals**

- The system must meet 99.9 percent monthly availability. _(00:00:29)_
- Exports of a 200-page notebook must complete in under 30 seconds. _(00:00:29)_

## Architecture

```mermaid
flowchart LR
  n_cmp_shared_db[("Shared database")]
  n_cmp_api_service["Notebook API service"]
  n_cmp_export_queue[/"RabbitMQ export queue"/]
  n_cmp_export_worker[["Export rendering worker"]]
  n_cmp_pdf_store[("PDF object store")]
  n_cmp_db_backups{{"Encrypted database backups"}}
  n_cmp_dead_letter_queue[/"RabbitMQ dead-letter queue"/]
  n_cmp_api_service -->|"enqueue export job"| n_cmp_export_queue
  n_cmp_export_queue -->|"deliver export job"| n_cmp_export_worker
  n_cmp_api_service -->|"read and write data"| n_cmp_shared_db
  n_cmp_export_worker -->|"read notebook data"| n_cmp_shared_db
  n_cmp_export_worker -->|"write PDF"| n_cmp_pdf_store
  n_cmp_shared_db -->|"archive snapshots and WAL"| n_cmp_db_backups
  n_cmp_api_service -->|"stream download"| n_cmp_pdf_store
  n_cmp_export_queue -->|"dead-letter failed jobs"| n_cmp_dead_letter_queue
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Shared database**: Single database with a separate schema per organization.
- **Notebook API service**: Accepts export requests over HTTP and returns a job id to the client.
- **RabbitMQ export queue**: Single durable queue carrying all export jobs with fair scheduling, operated by the platform team.
- **Export rendering worker**: Shared pool rendering notebook PDFs off the request path on existing Kubernetes.
- **PDF object store**: S3-compatible object storage holding rendered PDF exports in each region.
- **Encrypted database backups**: Daily encrypted database snapshots plus WAL archive, restore tested quarterly.
- **RabbitMQ dead-letter queue**: Holds render jobs that failed three retries; on-call is alerted.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Today the system uses one shared database for all data. _(00:00:51)_

### Tenancy model · decided

**Tenancy: separate schema per organization for v1.** Each organization gets its own database schema for v1, with migration tooling to handle slower migrations. Why: Clearer boundaries; RLS policies are hard to audit across every table. _(00:10:59)_

- Action: **Sana**: Write a threat model for the shared-table RLS option, including org context enforcement in each job. (due next Wednesday)
- Action: **Eli**: Complete the migration review for the schema-per-org tenancy migration tooling. (due Friday)
- Considered: ~~Tenancy: separate schema per organization~~, rejected at 00:02:10: Shared tables plus RLS tentatively preferred for easier migrations.
- Replaced: ~~Tenancy: shared tables with organization_id and row-level security~~ by "Tenancy: separate schema per organization for v1" at 00:10:59: Clearer boundaries; RLS policies are hard to audit across every table.

### Export pipeline · decided

**Exports: asynchronous worker queue.** Exports run on a worker queue so HTTP requests do not hold PDF rendering open; the API returns a job id. _(00:02:31)_

### Export queue · decided

**Queue: existing RabbitMQ.** Export jobs go through the existing RabbitMQ queue, operated by the platform team. Why: Durable jobs matter. _(00:03:24)_

- Considered: ~~Queue: existing Redis queue~~, rejected at 00:03:02: Redis queue is best effort; durable jobs matter.

### Export storage · decided

**Export output: PDFs in object storage.** Workers render PDFs into object storage. _(00:03:24)_

- Note: The object store is S3-compatible in each region. _(00:04:16)_

### Deployment · decided

**Deployment: workers on existing Kubernetes, separate from API.** Export workers run on the existing Kubernetes cluster as a separate deployment from the API. _(00:04:40)_

### Download link · decided

**Download link: 24-hour URL with required auth.** The download URL is valid 24 hours and identifies the export, but downloading requires user authentication; the API validates the session and streams from object storage. No public bearer links. Why: A forwarded link must not grant access on its own. _(00:03:51, updated 00:09:50)_

### File retention · decided

**Export file retention: seven days.** Export files are retained seven days to allow retry. Why: Allows retry. _(00:03:51)_

### Backups · decided

**Backups: whole-database snapshots plus WAL archive.** Backups are whole regional database snapshots (daily) plus WAL archive, encrypted; restore tooling can select a schema later. _(00:06:33, updated 00:12:17)_

- Note: Recovery point objective is one hour and recovery time objective is four hours. _(00:06:18)_
- Note: Backup restores are tested every quarter, including restoring a single organization schema as well as the full database. _(00:06:33, updated 00:21:03)_
- Action: **Victor**: Document the backup restore runbook, including a restore test that selects a single organization schema, not just the full database. (due Friday)

### Worker read source · tentative

**Export worker reads from primary.** Export workers read from the primary database for now; replica reads are not decided. Why: Replica lag may omit fresh edits. _(00:07:16)_

### Queue layout · decided

**Single durable queue with fair scheduling.** One durable queue carries all export jobs; each message carries org and notebook IDs, and fair scheduling prevents one org starving others. Why: Fair scheduling avoids one org starving others. _(00:07:53)_

- Action: **Unassigned**: Victor declined to take queue fairness instrumentation this sprint; unassigned.
- Considered: ~~Queue per organization~~, rejected at 00:07:40: A single durable queue is sufficient; messages carry org and notebook IDs.

### Authentication · open

_How is authentication handled and will the identity provider migrate?_

- Open: Identity provider migration is deferred to the next meeting; not decided today. _(00:08:22)_
- Note: Export authentication uses existing session tokens, with no change. _(00:08:40)_

### Worker tenancy · decided

**Workers select schema from job org id.** A single shared worker pool serves all organizations; each job carries the org id and the worker selects that organization's schema from it. The queue design is unchanged. _(00:11:26, updated 00:11:40)_

### Worker concurrency · tentative

**Worker concurrency: 12 per region.** Export worker concurrency starts at a cap of 12 workers per region, to be tuned after the load test benchmark. _(00:13:29)_

- Open: Whether to add autoscaling for export workers will be decided after the benchmark; the cap of 12 stays tentative until then. _(00:24:45)_
- Note: No autoscaler is added for export workers at this stage. _(00:13:44, updated 00:24:45)_
- Action: **Sana**: Run the export load test benchmark. Eli initially took it; Sana took it over because Eli has the migration review. (due next Tuesday)

### Failure handling · decided

**Failed renders: three retries then dead-letter queue.** Failed render jobs stay in RabbitMQ for three retries, then move to a dead-letter queue, and on-call is alerted. This stays within the single queue setup, not a new service. _(00:18:02)_

### Schema migrations · decided

**Schema migrations: shared versioned package, API before workers.** Workers and the API use the same versioned schema migration package; deployments roll out API first, then workers. _(00:19:15)_

## Open questions

- **Identity provider migration** (Authentication): Identity provider migration is deferred to the next meeting; not decided today. _(00:08:22)_
- **Worker autoscaling** (Worker concurrency): Whether to add autoscaling for export workers will be decided after the benchmark; the cap of 12 stays tentative until then. _(00:24:45)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Sana | Write a threat model for the shared-table RLS option, including org context enforcement in each job. | next Wednesday | 00:05:21 |
| Victor | Document the backup restore runbook, including a restore test that selects a single organization schema, not just the full database. | Friday | 00:14:12 |
| Sana | Run the export load test benchmark. Eli initially took it; Sana took it over because Eli has the migration review. | next Tuesday | 00:14:40 |
| Eli | Complete the migration review for the schema-per-org tenancy migration tooling. (to confirm) | Friday | 00:14:50 |
| Unassigned | Victor declined to take queue fairness instrumentation this sprint; unassigned. | — | 00:15:09 |

## Changelog

- `00:02:10` Updated "Tenancy: shared tables with organization_id and row-level security" (detail: "Shared tables carry organization_id on every row, with database row-level security enforcing isolation." → "Shared tables carry organization_id on every row, with database row-level security enforcing isolation. Tentative pending security review."; status: proposed → tentative; reason: — → Easier migrations if every query uses RLS.). Reason: Tentatively chosen, security review required
- `00:02:10` Updated "Tenancy: separate schema per organization" (status: proposed → rejected). Reason: Shared tables plus RLS tentatively preferred for easier migrations
- `00:03:24` Updated "Export output: PDFs in object storage" (status: proposed → accepted; topic: top-export-pipeline → top-export-storage). Reason: Separate choice from the async queue; agreed
- `00:05:43` Updated "Write threat model" (due: — → next Wednesday). Reason: Due date set
- `00:03:51` Updated "Download link: signed URL valid 24 hours" (status: proposed → accepted; topic: top-export-storage → top-download-link). Reason: Agreed; separate choice from storage
- `00:03:51` Updated "Export file retention: seven days" (status: proposed → accepted; topic: top-export-storage → top-file-retention). Reason: Agreed; separate choice from storage
- `00:09:50` Updated "Download link: 24-hour URL with required auth" (title: Download link: signed URL valid 24 hours → Download link: 24-hour URL with required auth; detail: "Exports are delivered through a signed download URL valid for 24 hours." → "The download URL is valid 24 hours and identifies the export, but downloading requires user authentication; the API validates the session and streams from object storage. No public bearer links."; reason: — → A forwarded link must not grant access on its own.). Reason: Signed URL alone is not enough; auth required on download
- `00:10:59` Updated "Workers must set org context per job" (status: accepted → dropped). Reason: Applied only to the shared-table RLS option, which was rejected
- `00:10:14` Updated "Security review of RLS tenancy" (status: open → done). Reason: Security review reported RLS policies are hard to audit
- `00:12:17` Updated "Backups: whole-database snapshots plus WAL archive" (title: Backups: daily snapshot plus WAL archive → Backups: whole-database snapshots plus WAL archive; detail: "The database is backed up with a daily snapshot plus WAL archive; snapshots are encrypted." → "Backups are whole regional database snapshots (daily) plus WAL archive, encrypted; restore tooling can select a schema later."). Reason: Agreed by the team
- `00:11:40` Updated "Workers select schema from job org id" (status: proposed → accepted; topic: top-deployment → top-worker-tenancy). Reason: Agreed; separate from deployment platform choice
- `00:22:10` Updated "Document restore runbook" (detail: "Document the backup restore runbook." → "Document the backup restore runbook, including a restore test that selects a single organization schema, not just the full database."). Reason: Scope extended to single-schema restore
- `00:21:03` Updated "Test restore quarterly" (detail: "Backup restores are tested every quarter." → "Backup restores are tested every quarter, including restoring a single organization schema as well as the full database."). Reason: Test scope extended to single-schema restore
- `00:24:45` Updated "No autoscaler for now" (status: accepted → tentative). Reason: Autoscaling to be revisited after benchmark
