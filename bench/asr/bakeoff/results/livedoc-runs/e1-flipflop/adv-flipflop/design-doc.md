# Package registry mirror for build farms: design

Design of a package registry mirror for build farms, because workers currently wait on public registries.

> **Status at 00:25:07:** 9 decisions · 1 open question · 4 action items

## Summary

Build farms of up to 900 workers will fetch npm, PyPI and Maven Central packages through a regional pull-through cache that stores unrepacked, signature-verified packages. Packages are immutable objects in an S3-compatible store with Postgres metadata, retained 90 days after last access, with availability announced over Kafka. Still open: whether provenance attestations are stored and exposed, and whether the proposed shared cache uses per-build-identity auth.

## Requirements and constraints

**Goals**

- A package must be available in a region within two minutes of first request anywhere. _(00:01:04)_
- Upstream signatures and checksums are preserved; packages are not repacked. _(00:01:24)_
- Popular packages must be copied to all regions within two minutes of first request anywhere. _(00:07:13)_
- Fetches from upstream use TLS and metadata must be signed. _(00:08:42)_

**Non-goals**

- Existing macOS signing is unchanged and out of scope. _(00:16:41)_

**Context**

- Build farms peak at 900 workers, 70 percent Linux and the rest macOS. _(00:00:31)_

## Architecture

```mermaid
flowchart LR
  n_cmp_build_workers(["Build workers"])
  n_cmp_pull_through_cache["Pull-through cache"]
  n_cmp_public_registries(["Public package registries"])
  n_cmp_object_store[("S3-compatible object store")]
  n_cmp_metadata_db[("Postgres metadata store")]
  n_cmp_kafka_topic[/"Regional Kafka topic"/]
  n_cmp_build_workers -->|"request package"| n_cmp_pull_through_cache
  n_cmp_pull_through_cache -->|"fetch upstream package"| n_cmp_public_registries
  n_cmp_pull_through_cache -->|"write package object"| n_cmp_object_store
  n_cmp_pull_through_cache -->|"write package metadata"| n_cmp_metadata_db
  n_cmp_pull_through_cache -->|"announce digest availability"| n_cmp_kafka_topic
  n_cmp_kafka_topic -->|"notify other regions"| n_cmp_pull_through_cache
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Build workers**: Build farm workers that fetch packages during builds, up to 900 at peak.
- **Pull-through cache**: One regional cache service: serves unrepacked packages and the co-located admin API.
- **Public package registries**: Upstream npm, PyPI and Maven Central, the source of packages.
- **S3-compatible object store**: Holds immutable package objects, 8 TB first-rollout cap and 16 TB hard limit per region.
- **Postgres metadata store**: Holds package metadata, enabling easy eviction of cached packages.
- **Regional Kafka topic**: Announces package digest availability so other regions fetch the immutable object.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: Egress is capped at 2 gigabits per region. _(00:00:31)_
- Note: Build workers currently fetch packages from public registries and wait on them. _(00:00:03)_

### Registries in scope · decided

**Registries in scope: npm, PyPI, Maven Central.** Day one covers npm, PyPI and Maven Central. Why: Java builds have the same pain. _(00:03:03)_

### Registry scope · context

- Note: Docker images are not mirrored; they use the container registry. _(00:03:03)_

### Storage · decided

**Storage: S3-compatible object store with Postgres metadata.** Packages are stored as immutable objects in an S3-compatible object store, keyed by registry and digest; metadata lives in Postgres. Why: Postgres metadata makes eviction easy; retention queries need relational joins to build eviction batches. _(00:04:05, updated 00:19:20)_

- Considered: ~~Metadata in DynamoDB~~, rejected at 00:19:03: retention queries need relational joins to build eviction batches.

### Retention · decided

**Retention: 90 days after last access.** Cached packages are retained for 90 days after last access. Why: platform leads need more time for quarterly rebuilds. _(00:05:19, updated 00:10:13)_

### Storage cap · decided

**Alert at 80 percent of cap.** Alert when a region's storage reaches 80 percent of the cap. Why: agreed for first rollout. _(00:06:28)_

- Settled: Resolved: 8 TB per region for the first rollout. _(00:06:15, updated 00:06:28)_

### Cross region replication · decided

**Regional Kafka topic announces digest availability.** A regional Kafka topic announces digest availability; other regions then fetch the immutable object. The existing regional Kafka is reused and no new cluster is created. Why: Kafka is already supported by the data platform. _(00:08:20, updated 00:14:37)_

- Note: A regional Kafka already exists and is supported by the data platform team. _(00:14:23)_
- Considered: ~~No proactive replication~~, rejected at 00:07:13: does not meet the two-minute all-regions requirement.
- Considered: ~~Cache daemons poll each other~~, rejected at 00:07:49: team chose Kafka notification instead.

### Access control and provenance · decided

**Service account is the only writer; workers get region-scoped read-only credentials.** Only a service account writes to the mirror. Build workers receive region-scoped read-only credentials. Why: builders should not have write access. _(00:08:53)_

- Open: Undecided whether the mirror stores and exposes provenance attestations; depends on what the build platform emits. _(00:09:37)_
- Note: Upstream signature and checksum verification is required. Attestation format can follow and is not a launch gate. _(00:09:20)_
- Action: **Omar**: Inventory what provenance attestations the build platform emits; inventory only, not attestation design. (due Thursday)

### Rollout · under discussion

- Proposed: **Rollout: 10 teams, then 50, then all**: Rollout starts with a canary of 10 teams, then 50 teams, then all build teams. _(00:12:43)_
- Action: **Priya**: Benchmark object fetch latency. (due next Monday)

### Expiry · under discussion

- Proposed: **Expire metadata and blobs together; no archive tier in v1**: Metadata and blobs expire together, and there is no separate archive tier in v1. _(00:11:41)_

### Cache sharing and auth · closed

- Note: The design includes no CDN. _(00:15:18)_
- Considered: ~~CDN in front of the mirror~~, rejected at 00:15:01: private packages and per-build auth make it awkward.

### Other decisions

- **Pull-through cache in front of public registries**: The mirror is a pull-through cache: fetch from the public registry on first miss, then serve from the regional mirror. _(00:01:51, updated 00:02:08)_
- **Hard cap of 16 TB per region**: Hard storage cap of 16 terabytes per region. Why: headroom for longer retention. _(00:06:02, updated 00:10:36)_
- **One cache service per region with co-located admin API**: Each region runs one cache service that also serves the admin API; there is no separate control plane. _(00:12:23)_
- Proposed: **Shared cache with per-build-identity auth**: The cache is shared across builds; access is authenticated per build identity, and namespace is used for audit only. _(00:04:27)_

## Open questions

- **Store and expose provenance attestations?** (Access control and provenance): Undecided whether the mirror stores and exposes provenance attestations; depends on what the build platform emits. _(00:09:37)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Omar | Inventory what provenance attestations the build platform emits; inventory only, not attestation design. | Thursday | 00:09:52 |
| Priya | Benchmark object fetch latency. | next Monday | 00:13:29 |
| Lena | Write the cache invalidation note. Omar declined (incident rotation); Lena took it. | Friday | 00:13:53 |
| Priya | Review the invalidation note written by Lena. | — | 00:14:12 |

## Changelog

- `00:02:08` Updated "Pull-through cache in front of public registries" (detail: "Start with a pull-through cache in front of public registries." → "The mirror is a pull-through cache: fetch from the public registry on first miss, then serve from the regional mirror."; status: proposed → accepted). Reason: Priya endorsed, no objection
- `00:03:03` Added decision "Registries in scope: npm, PyPI, Maven Central" as accepted. Revised during the discussion from: "npm and PyPI first; Maven later".
- `00:05:19` Added decision "Retention: 60 days after last access" as accepted. Revised during the discussion from: "30 days after last access".
- `00:06:28` Updated "Hard cap of 8 TB per region" (title: Hard cap of 4 TB per region → Hard cap of 8 TB per region; detail: "Proposed hard storage cap of 4 terabytes per region." → "Hard storage cap of 8 terabytes per region for the first rollout."; status: proposed → accepted; reason: — → a smaller cap could evict hot packages at 900 workers). Reason: agreed by the team for first rollout
- `00:06:28` Updated "Per-region cap size" (title: Per-region cap: 4 TB or 8 TB? → Per-region cap size; detail: "4 TB may evict hot packages at 900 workers; 8 TB was suggested. Not settled." → "Resolved: 8 TB per region for the first rollout."; status: open → resolved). Reason: team chose 8 TB
- `00:10:13` Updated "Retention: 90 days after last access" (title: Retention: 60 days after last access → Retention: 90 days after last access; detail: "Cached packages are retained for 60 days after last access." → "Cached packages are retained for 90 days after last access."; confidence: high → low; reason: disk is cheap → platform leads need more time for quarterly rebuilds). Reason: platform leads want longer retention for quarterly rebuilds
- `00:10:36` Updated "Hard cap of 16 TB per region" (title: Hard cap of 8 TB per region → Hard cap of 16 TB per region; detail: "Hard storage cap of 8 terabytes per region for the first rollout." → "Hard storage cap of 16 terabytes per region."; confidence: high → low; reason: a smaller cap could evict hot packages at 900 workers → headroom for longer retention). Reason: longer retention requires more storage; proposed doubling
- `00:10:50` Confirmed "Retention: 90 days after last access".
- `00:10:50` Confirmed "Hard cap of 16 TB per region".
- `00:11:41` Updated "Expire metadata and blobs together; no archive tier in v1" (topic: top-retention → top-expiry). Reason: separate choice from retention period
- `00:14:37` Updated "Regional Kafka topic announces digest availability" (detail: "A regional Kafka topic announces digest availability; other regions then fetch the immutable object." → "A regional Kafka topic announces digest availability; other regions then fetch the immutable object. The existing regional Kafka is reused and no new cluster is created."; reason: agreed by the team → Kafka is already supported by the data platform). Reason: team chose to retain existing Kafka
- `00:16:10` Updated "Inventory build platform attestation output" (detail: "Check what provenance attestations the build platform emits." → "Inventory what provenance attestations the build platform emits; inventory only, not attestation design."). Reason: Omar clarified scope
- `00:19:20` Updated "Storage: S3-compatible object store with Postgres metadata" (reason: Postgres metadata makes eviction easy → Postgres metadata makes eviction easy; retention queries need relational joins to build eviction batches). Reason: Postgres metadata retained after reconsidering alternatives
