# Package registry mirror for build farms: design

Design review of a package registry mirror for build farms, because build workers currently wait on public registries.

> **Status at 00:08:53:** 14 decisions (1 tentative) · 1 open question · 4 action items · 3 to confirm

## Summary

Build workers will fetch npm, PyPI and Maven Central packages through a regional pull-through cache mirror instead of public registries, preserving upstream signatures and checksums. Package blobs sit in an S3-compatible store with metadata in Postgres, and a regional Kafka topic announces digests so other regions fetch on demand. Still open: whether provenance attestations are stored and exposed, which depends on what the build platform emits.

## Requirements and constraints

**Goals**

- A package must be available in a region within two minutes of its first request anywhere. _(00:01:04)_
- The mirror must preserve upstream signatures and checksums and must not repack packages. _(00:01:24)_
- The mirror must use TLS to upstream registries and signed metadata. Builders must not have write access to the mirror. _(to confirm)_ _(00:08:42)_

**Non-goals**

- The mirror does not handle Docker images; those use the container registry. _(00:03:03)_
- Existing macOS signing stays unchanged and is out of scope for the mirror. _(00:16:41)_

**Context**

- The build farm peaks at 900 workers, 70% Linux and the rest macOS. _(00:00:31)_
- Egress is capped at 2 gigabits per region. _(00:00:31)_

## Architecture

```mermaid
flowchart LR
  n_cmp_build_workers[["Build workers"]]
  n_cmp_public_registries(["Public package registries"])
  n_cmp_package_mirror["Package registry mirror"]
  n_cmp_package_blob_store[("S3-compatible object store")]
  n_cmp_package_metadata_db[("Postgres metadata store")]
  n_cmp_digest_kafka_topic[/"Regional Kafka topic"/]
  n_cmp_remote_regional_mirrors["Remote regional mirrors"]
  n_cmp_build_workers -->|"fetch packages"| n_cmp_package_mirror
  n_cmp_package_mirror -->|"pull upstream packages"| n_cmp_public_registries
  n_cmp_package_mirror -->|"store package blobs"| n_cmp_package_blob_store
  n_cmp_package_mirror -->|"write package metadata"| n_cmp_package_metadata_db
  n_cmp_package_mirror -->|"announce digest availability"| n_cmp_digest_kafka_topic
  n_cmp_digest_kafka_topic -->|"notify digest availability"| n_cmp_remote_regional_mirrors
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Build workers**: Build farm workers that fetch packages during builds using read-only regional credentials.
- **Public package registries**: Upstream public registries that the mirror pulls packages from.
- **Package registry mirror**: Regional pull-through cache serving npm, PyPI and Maven packages without repacking.
- **S3-compatible object store**: Stores immutable cached package blobs, keyed by registry and digest.
- **Postgres metadata store**: Stores package metadata and drives eviction 90 days after last access.
- **Regional Kafka topic**: Announces when a package digest becomes available to other regions.
- **Remote regional mirrors**: Mirrors in other regions that fetch announced package blobs on notification.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Build farm workers currently fetch packages from public registries and spend time waiting on them. _(00:00:03)_

### Mirror approach · decided

**Pull-through cache in front of public registries.** Use a pull-through cache in front of public registries: fetch from upstream on first miss, then serve from the regional mirror. _(00:01:51, updated 00:02:08)_

- Considered: ~~Switch to a CDN~~, rejected at 00:15:01: Private packages and per-build auth make a CDN awkward; no replacement proposed.

### Ecosystem scope · decided

**Ecosystems: npm, PyPI and Maven Central.** The mirror supports npm, PyPI and Maven Central from day one. Why: Java builds have the same pain as the others. _(00:02:44, updated 00:03:03)_

- Replaced: ~~Initial ecosystems: npm and PyPI~~ by "Ecosystems: npm, PyPI and Maven Central" at 00:03:03: Lena agreed to include Maven from day one.

### Mirror storage · decided

**Metadata in Postgres; blobs in S3-compatible store.** Package metadata is kept in Postgres. Blobs stay in the S3-compatible object store, immutable and keyed by registry and digest. Why: Retention queries need relational joins to build eviction batches. _(00:19:03)_

- Replaced: ~~Storage: S3-compatible object store with Postgres metadata~~ by "Metadata in DynamoDB" at 00:18:27: Metadata moves from Postgres to DynamoDB.
- Replaced: ~~Metadata in DynamoDB~~ by "Metadata in Postgres; blobs in S3-compatible store" at 00:19:03: Retention queries need relational joins to build eviction batches.

### Cache sharing · decided

**Single shared cache across namespaces.** Proposal for one shared cache for all builds; namespace is used for audit only, not for cache partitioning. _(00:04:27, updated 00:04:51)_

### Mirror authentication · decided

**Authentication per build identity.** Proposal to authenticate requests per build identity. _(00:04:27, updated 00:04:51)_

### Cache retention · decided

**Retention: 90 days after last access.** Cached packages are evicted 90 days after last access. Why: Gives platform leads more time for quarterly rebuilds. _(00:04:51, updated 00:10:50)_

- Note: Keeping cold packages is cheap in storage, but metadata scans (e.g. for eviction) become expensive as retention grows. _(00:11:12)_

### Cache size cap · decided

**Hard cache cap of 16 TB per region.** Hard cap of 16 terabytes of cache per region, with an alert at 80 percent of the cap. Applies to the first rollout. Why: Extra headroom for longer retention. _(00:06:02, updated 00:10:50)_

- Settled: Resolved: the regional cap was raised to 16 TB to accommodate 90-day retention. _(00:10:26, updated 00:10:50)_

### Cross-region replication · decided

**Regional Kafka topic announces digest availability.** A regional Kafka topic announces digest availability; other regions fetch the immutable object on notification. _(00:07:29, updated 00:07:49)_

- Note: Regional Kafka already exists and is supported by the data platform team. _(00:14:23)_
- Settled: Replication is driven by a regional Kafka topic that announces digest availability; regions fetch the immutable object. _(00:06:51, updated 00:07:49)_
- Considered: ~~No proactive replication; fetch upstream on first regional request~~, rejected at 00:08:20: Replication must meet the 2-minute availability requirement, so the team chose Kafka-notified replication; Priya agreed.
- Considered: ~~Replicate popular packages to all regions within 2 minutes~~, rejected at 00:08:20: Folded into the accepted Kafka notification approach, which implements this goal.
- Considered: ~~Cache daemons poll each other~~, rejected at 00:07:49: Turned down in favour of regional Kafka notification.

### Write access · decided

**Service account sole writer; region-scoped read-only worker credentials.** Only a service account can write to the mirror. Build workers receive region-scoped read-only credentials. _(00:08:53, updated 00:09:16)_

### Provenance attestation · tentative

**Provenance attestation: not a launch gate.** Upstream signature and checksum verification is required at launch. Provenance attestation format can follow later and is not a launch gate. _(to confirm)_ _(00:09:16, updated 00:09:20)_

- Open: Undecided whether the mirror stores and exposes provenance attestations; depends on what the build platform emits. _(00:09:37)_
- Action: **Omar**: Inventory which provenance attestations the build platform emits. Scope is the inventory only, not attestation design. (due Thursday)

### Expiry model · decided

**Expire metadata and blobs together; no archive tier in v1.** Metadata and blobs expire together. There is no separate archive tier in v1. _(00:11:25, updated 00:11:41)_

### Control plane · decided

**Admin API served by cache service; no separate control plane.** Each region runs one cache service, and the admin endpoint is co-located in it. No separate regional control plane. _(00:12:07, updated 00:12:23)_

### Rollout plan · decided

**Rollout: canary 10 teams, then 50, then all.** Rollout starts with a canary of 10 teams, expands to 50 teams, then to all build teams. _(00:12:43, updated 00:13:01)_

### Kafka cluster · decided

**Kafka: reuse existing regional clusters.** The mirror uses the existing regional Kafka supported by the data platform; no new cluster is created. _(00:14:37)_

## Open questions

- **Store and expose provenance attestations?** (Provenance attestation): Undecided whether the mirror stores and exposes provenance attestations; depends on what the build platform emits. _(00:09:37)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Omar | Inventory which provenance attestations the build platform emits. Scope is the inventory only, not attestation design. | Thursday | 00:09:37 |
| Priya | Benchmark object fetch latency for the mirror. | next Monday | 00:13:29 |
| Lena | Write the cache invalidation note. Omar declined (on incident rotation); Lena took it. | Friday | 00:13:44 |
| Priya | Priya reviews the cache invalidation note that Lena writes. | — | 00:14:12 |

## Changelog

- `00:02:08` Updated "Pull-through cache in front of public registries" (detail: "Proposal to start with a pull-through cache in front of public registries." → "Use a pull-through cache in front of public registries: fetch from upstream on first miss, then serve from the regional mirror."; status: proposed → accepted). Reason: Endorsed by Priya with no objection
- `00:03:03` "Initial ecosystems: npm and PyPI" superseded by "Include Maven Central from day one". Reason: Lena agreed to include Maven from day one
- `00:03:03` Updated "Ecosystems: npm, PyPI and Maven Central" (title: Include Maven Central from day one → Ecosystems: npm, PyPI and Maven Central; detail: "Proposal to include Maven Central at launch alongside npm and PyPI." → "The mirror supports npm, PyPI and Maven Central from day one."; reason: Java builds have the same pain → Java builds have the same pain as the others.). Reason: Title and detail restated as decided scope
- `00:03:43` Updated "Storage: S3-compatible object store with Postgres metadata" (detail: "Proposal to store package blobs in an S3-compatible object store, with metadata in Postgres." → "Package blobs live in an S3-compatible object store, immutable and keyed by registry and digest. Metadata is kept in Postgres."; status: proposed → accepted; reason: — → Metadata in Postgres makes eviction easy.). Reason: Omar built on the proposal with no objection
- `00:05:07` Updated "Retention: 60 days after last access" (title: Retention: 30 days after last access → Retention: 60 days after last access; detail: "Proposal to evict cached packages 30 days after last access." → "Proposal to evict cached packages 60 days after last access."; reason: — → Disk is cheap.). Reason: Lena asked to raise retention from the draft value to 60 days
- `00:05:19` Updated "Retention: 60 days after last access" (detail: "Proposal to evict cached packages 60 days after last access." → "Cached packages are evicted 60 days after last access."; status: proposed → accepted). Reason: Priya agreed to 60 days
- `00:05:36` Updated "Retention: 60 days after last access" (confidence: high → low). Reason: Omar questioned whether the agreed 60 was days or gigabytes; needs confirmation
- `00:05:42` Confirmed "Retention: 60 days after last access".
- `00:06:15` Updated "Hard cache cap of 8 TB per region" (title: Hard cache cap of 4 TB per region → Hard cache cap of 8 TB per region; detail: "Proposal to enforce a hard cap of 4 terabytes of cache per region." → "Proposal to enforce a hard cap of 8 terabytes of cache per region."; reason: — → A lower cap could evict hot packages at 900 workers.). Reason: Omar suggested raising the cap to 8 TB
- `00:06:28` Updated "Hard cache cap of 8 TB per region" (detail: "Proposal to enforce a hard cap of 8 terabytes of cache per region." → "Hard cap of 8 terabytes of cache per region, with an alert at 80 percent of the cap. Applies to the first rollout."; status: proposed → tentative). Reason: Agreed for the first rollout only
- `00:07:49` Updated "Regional Kafka topic announces digest availability" (detail: "Proposal for a regional Kafka topic that announces when a package digest becomes available, so other regions can fetch it." → "A regional Kafka topic announces digest availability; other regions fetch the immutable object on notification."; status: proposed → accepted). Reason: Lena chose the Kafka notification approach
- `00:07:49` Updated "Cache daemons poll each other" (status: proposed → rejected). Reason: Turned down in favour of regional Kafka notification
- `00:07:49` Updated "Cross-region replication approach" (detail: "How packages get replicated between regions is not yet decided, given the requirement to be available in a region within two minutes of first request anywhere." → "Replication is driven by a regional Kafka topic that announces digest availability; regions fetch the immutable object."; status: open → resolved). Reason: Team chose Kafka notification
- `00:08:20` Updated "No proactive replication; fetch upstream on first regional request" (status: proposed → rejected). Reason: Replication must meet the 2-minute availability requirement, so the team chose Kafka-notified replication; Priya agreed
- `00:08:20` Updated "Replicate popular packages to all regions within 2 minutes" (status: proposed → rejected). Reason: Folded into the accepted Kafka notification approach, which implements this goal
- `00:09:20` Updated "Provenance attestation: not a launch gate" (title: Require provenance attestation → Provenance attestation: not a launch gate; detail: "Proposal to require provenance attestation for mirrored packages." → "Upstream signature and checksum verification is required at launch. Provenance attestation format can follow later and is not a launch gate."; status: proposed → tentative; confidence: high → low). Reason: Omar proposed deferring attestation; no objection, but deferral is conditional on follow-up
- `00:09:52` Updated "Check what attestations the build platform emits" (due: — → Thursday; confidence: low → high). Reason: Omar committed to inventory by Thursday
- `00:04:51` Updated "Single shared cache across namespaces" (status: proposed → accepted; confidence: high → low). Reason: Team moved on building on it without objection.
- `00:04:51` Updated "Authentication per build identity" (status: proposed → accepted; confidence: high → low). Reason: Team moved on building on it without objection.
- `00:08:20` Confirmed "Cross-region replication approach".
- `00:09:16` Updated "Service account sole writer; region-scoped read-only worker credentials" (status: proposed → accepted; confidence: high → low). Reason: Builds on the agreed read-only builders requirement without objection.
- `00:10:36` Updated "Hard cache cap of 16 TB per region" (title: Hard cache cap of 8 TB per region → Hard cache cap of 16 TB per region; detail: "Hard cap of 8 terabytes of cache per region, with an alert at 80 percent of the cap. Applies to the first rollout." → "Hard cap of 16 terabytes of cache per region, with an alert at 80 percent of the cap. Applies to the first rollout."; confidence: high → low; reason: A lower cap could evict hot packages at 900 workers. → Extra headroom for longer retention.). Reason: Omar proposed doubling the cap to 16 TB for headroom
- `00:10:50` Updated "Hard cache cap of 16 TB per region" (confidence: low → high). Reason: Lena agreed to 16 TB
- `00:10:50` Updated "Retention: 90 days after last access" (title: Retention: 60 days after last access → Retention: 90 days after last access; detail: "Cached packages are evicted 60 days after last access." → "Cached packages are evicted 90 days after last access."; reason: Disk is cheap. → Gives platform leads more time for quarterly rebuilds.). Reason: Agreed to extend retention to 90 days
- `00:10:50` Updated "Regional cap sizing for longer retention" (title: Is the 8 TB regional cap enough? → Regional cap sizing for longer retention; detail: "If retention is extended (platform leads want 90 days for quarterly rebuilds), the 8 TB per-region cap may be too tight and needs reconsideration." → "Resolved: the regional cap was raised to 16 TB to accommodate 90-day retention."; status: open → resolved). Reason: Cap raised to 16 TB alongside 90-day retention
- `00:11:41` Updated "Expire metadata and blobs together; no archive tier in v1" (status: tentative → accepted). Reason: Lena agreed to coordinated expiration
- `00:12:23` Updated "Admin API served by cache service; no separate control plane" (detail: "The cache service itself serves the admin API. No additional regional control plane is introduced." → "Each region runs one cache service, and the admin endpoint is co-located in it. No separate regional control plane."; status: proposed → accepted). Reason: Agreed by Lena
- `00:13:53` Updated "Write cache invalidation" (detail: "Write cache invalidation for the mirror. Omar declined (on incident rotation this week); unassigned." → "Write the cache invalidation note. Omar declined (on incident rotation); Lena took it."; owner: — → Lena; due: — → Friday). Reason: Lena took it after Omar declined
- `00:15:01` Updated "Switch to a CDN" (status: proposed → rejected). Reason: Private packages and per-build auth make a CDN awkward; no replacement proposed
- `00:15:18` Confirmed "Switch to a CDN".
- `00:16:10` Updated "Check what attestations the build platform emits" (detail: "Find out what provenance attestations the build platform emits." → "Inventory which provenance attestations the build platform emits. Scope is the inventory only, not attestation design."). Reason: Omar clarified the scope is inventory only
- `00:18:27` Updated "Metadata in DynamoDB" (detail: "Proposal to move package metadata from Postgres to DynamoDB." → "Package metadata is stored in DynamoDB, keyed by registry and digest. Blobs stay in the S3-compatible object store."; reason: Avoids regional database scaling → Avoids regional database scaling; item access is by registry and digest, so the key fits.). Reason: Omar endorsed Lena's proposal
- `00:18:27` "Storage: S3-compatible object store with Postgres metadata" superseded by "Metadata in DynamoDB". Reason: Metadata moves from Postgres to DynamoDB
- `00:18:41` Updated "Metadata in DynamoDB" (detail: "Package metadata is stored in DynamoDB, keyed by registry and digest. Blobs stay in the S3-compatible object store." → "Package metadata is stored in DynamoDB, keyed by registry and digest, starting with the first region. Blobs stay in the S3-compatible object store."; status: accepted → tentative). Reason: Accepted for the first region only
- `00:10:50` Updated "Hard cache cap of 16 TB per region" (status: tentative → accepted). Reason: Agreed explicitly by the team
- `00:13:01` Updated "Rollout: canary 10 teams, then 50, then all" (status: proposed → accepted). Reason: Team treated it as the operational rollout plan with no objection
- `00:04:27` Confirmed "Single shared cache across namespaces".
- `00:04:27` Confirmed "Authentication per build identity".
- `00:08:53` Confirmed "Service account sole writer; region-scoped read-only worker credentials".
