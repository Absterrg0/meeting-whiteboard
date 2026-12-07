# Package registry mirror for build farms: design

Design of a package registry mirror for build farms, because workers currently wait on public registries.

> **Status at 00:19:20:** 14 decisions (1 tentative) · 1 open question · 3 action items · 1 to confirm

## Summary

We are building a regional pull-through package mirror so build workers stop waiting on public registries. It serves npm, PyPI and Maven Central from one cache service per region, storing immutable blobs in an S3-compatible object store and metadata in Postgres, with 90-day retention. Regions announce new digests over the existing regional Kafka topic; provenance attestation storage remains open.

## Requirements and constraints

**Goals**

- A package must be available in a region within two minutes of its first request anywhere. _(00:01:04)_
- Upstream signatures and checksums are preserved; packages are not repacked. _(00:01:24)_
- Upstream fetches use TLS and metadata is signed. _(00:08:42)_

**Non-goals**

- Existing macOS signing is unchanged and out of scope. _(00:16:41)_

**Context**

- Build workers currently wait on public registries to fetch packages. _(00:00:03)_
- Peak is 900 workers, 70 percent Linux and the rest macOS. _(00:00:31)_
- Egress is capped at 2 gigabits per region. _(00:00:31)_

## Architecture

```mermaid
flowchart LR
  n_cmp_build_workers(["Build workers"])
  n_cmp_regional_package_mirror["Regional package mirror"]
  n_cmp_public_registries(["Public package registries"])
  n_cmp_package_object_store[("S3-compatible object store")]
  n_cmp_metadata_postgres[("Postgres metadata store")]
  n_cmp_regional_kafka_topic[/"Regional Kafka topic"/]
  n_cmp_build_workers -->|"fetch package"| n_cmp_regional_package_mirror
  n_cmp_regional_package_mirror -->|"fetch upstream package"| n_cmp_public_registries
  n_cmp_regional_package_mirror -->|"write package blobs"| n_cmp_package_object_store
  n_cmp_regional_package_mirror -->|"write package metadata"| n_cmp_metadata_postgres
  n_cmp_regional_package_mirror -->|"publish digest announcement"| n_cmp_regional_kafka_topic
  n_cmp_regional_kafka_topic -->|"notify digest availability"| n_cmp_regional_package_mirror
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Build workers**: Build farm workers, up to 900 at peak, 70 percent Linux and the rest macOS.
- **Regional package mirror**: Per-region pull-through cache with co-located admin API, serving packages without repacking upstream signatures.
- **Public package registries**: Upstream npm, PyPI and Maven Central registries the mirror fetches from on a miss.
- **S3-compatible object store**: Holds immutable package blobs keyed by registry and digest, expired together with metadata.
- **Postgres metadata store**: Holds package metadata for the mirror, expired together with blobs.
- **Regional Kafka topic**: Announces package digest availability so other regions can fetch the object.

## Decisions

### Mirror approach · decided

**Pull-through cache with regional mirrors.** A pull-through cache sits in front of public registries: fetch on first miss, then serve from the regional mirror. _(00:02:08)_

### Supported ecosystems · decided

**Ecosystems: npm, PyPI, Maven Central on day one.** The mirror supports npm, PyPI and Maven Central from day one. Why: Java builds have the same pain. _(00:03:03)_

- Note: Docker images are out of scope; they use the container registry. _(00:03:03)_

### Storage · decided

**Storage: S3-compatible object store with Postgres metadata.** Package blobs go in an S3-compatible object store, with metadata in Postgres. Why: Postgres metadata makes eviction easy; retention queries need relational joins to build eviction batches. _(00:03:26, updated 00:19:20)_

- Considered: ~~Metadata in DynamoDB~~, rejected at 00:19:03: retention queries need relational joins to build eviction batches.

### Cache access and auth · decided

**Shared cache with per-build-identity auth.** The cache is shared across builds; authentication is per build identity, and namespace is used for audit only. _(to confirm)_ _(00:04:27)_

### Retention · decided

**Retention: 90 days after last access.** Cached packages are retained for 90 days after last access. Why: platform leads need more time for quarterly rebuilds. _(00:05:19, updated 00:10:50)_

### Object keying · decided

**Objects immutable, keyed by registry and digest.** Stored objects are immutable and keyed by registry and digest. _(00:03:43, updated 00:04:05)_

### Cross-region replication · decided

**Replication: regional Kafka topic announces digests.** A regional Kafka topic announces digest availability; regions then fetch the immutable object. _(00:08:20)_

- Note: Kafka is already run regionally and supported by the data platform team. _(00:14:23)_
- Considered: ~~No proactive cross-region replication~~, rejected at 00:07:13: popular packages must reach all regions within two minutes of first request anywhere.
- Considered: ~~Cache daemons poll each other~~, rejected at 00:07:49: regional Kafka notification chosen instead.

### Capacity cap · tentative

**Hard cap 16 TB per region, alert at 80%.** Each region has a hard storage cap of 16 TB, with an alert at 80 percent usage. Applies to the first rollout. Why: headroom for longer retention. _(00:06:28, updated 00:10:50)_

### Write access · decided

**Service account sole writer; workers read-only per region.** Only a service account can write to the cache; build workers get region-scoped read-only credentials. Why: builders should not have write access. _(00:08:53)_

### Provenance attestation · decided

**Launch gate: upstream signature and checksum.** Upstream signature and checksum verification is required at launch; attestation format is not a launch gate. _(00:09:20)_

- Open: Undecided whether to store and expose provenance attestations; depends on what the build platform emits. _(00:09:37)_
- Action: **Omar**: Inventory only what provenance attestations the build platform emits; not attestation design. (due Thursday)

### Expiration · decided

**Expire metadata and blobs together; no archive tier in v1.** Metadata and blobs expire together in a coordinated way. There is no separate archive tier in v1. _(00:11:41)_

- Note: Cold packages are cheap to store, but metadata scans become expensive. _(00:11:12)_

### Control plane · decided

**One cache service per region with co-located admin API.** Each region runs one cache service that also serves the admin API; no separate control plane. _(00:12:23)_

### Rollout · decided

**Rollout: canary 10 teams, then 50, then all.** Rollout starts with a canary of 10 teams, then 50 teams, then all build teams. _(00:12:43, updated 00:13:01)_

### Kafka cluster · decided

**Reuse existing regional Kafka; no new cluster.** The announcement topic runs on the existing regional Kafka; no new cluster is created. _(00:14:37)_

### Package delivery · closed

_Is a CDN used to serve packages?_

- Considered: ~~Serve via CDN~~, rejected at 00:15:18: private packages and per-build auth make a CDN awkward.

## Open questions

- **Store and expose provenance attestations?** (Provenance attestation): Undecided whether to store and expose provenance attestations; depends on what the build platform emits. _(00:09:37)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Omar | Inventory only what provenance attestations the build platform emits; not attestation design. | Thursday | 00:09:52 |
| Priya | Benchmark object fetch latency. | next Monday | 00:13:29 |
| Lena | Write the cache invalidation note. Omar declined (incident rotation); Lena took it; Priya will review. | Friday | 00:13:53 |

## Changelog

- `00:04:05` Updated "Storage: S3-compatible object store with Postgres metadata" (status: proposed → accepted; reason: — → Postgres metadata makes eviction easy). Reason: agreed by the team
- `00:05:19` Added decision "Retention: 60 days after last access" as accepted. Revised during the discussion from: "30 days after last access".
- `00:04:05` Updated "Objects immutable, keyed by registry and digest" (status: proposed → accepted; topic: top-storage → top-object-keying). Reason: separate choice from storage backend; no objection
- `00:06:28` Added decision "Hard cap 8 TB per region, alert at 80%" as tentative. Revised during the discussion from: "4 TB per region".
- `00:07:13` Updated "No proactive cross-region replication" (status: proposed → rejected). Reason: popular packages must reach all regions within two minutes of first request anywhere
- `00:10:50` Updated "Retention: 90 days after last access" (title: Retention: 60 days after last access → Retention: 90 days after last access; detail: "Cached packages are retained for 60 days after last access." → "Cached packages are retained for 90 days after last access."; reason: disk is cheap → platform leads need more time for quarterly rebuilds). Reason: platform leads want quarterly rebuilds supported
- `00:10:50` Updated "Hard cap 16 TB per region, alert at 80%" (title: Hard cap 8 TB per region, alert at 80% → Hard cap 16 TB per region, alert at 80%; detail: "Each region has a hard storage cap of 8 TB, with an alert at 80 percent usage. Applies to the first rollout." → "Each region has a hard storage cap of 16 TB, with an alert at 80 percent usage. Applies to the first rollout."; reason: a smaller cap could evict hot packages at 900 workers → headroom for longer retention). Reason: longer retention needs more headroom
- `00:13:01` Updated "Rollout: canary 10 teams, then 50, then all" (status: proposed → accepted). Reason: operational plan, no objection
- `00:16:10` Updated "Inventory attestations the build platform emits" (detail: "Inventory what provenance attestations the build platform emits." → "Inventory only what provenance attestations the build platform emits; not attestation design."). Reason: scope clarified as inventory only
- `00:19:03` Updated "Metadata in DynamoDB" (status: proposed → rejected). Reason: retention queries need relational joins to build eviction batches
- `00:19:20` Updated "Storage: S3-compatible object store with Postgres metadata" (reason: Postgres metadata makes eviction easy → Postgres metadata makes eviction easy; retention queries need relational joins to build eviction batches). Reason: Postgres metadata reaffirmed
