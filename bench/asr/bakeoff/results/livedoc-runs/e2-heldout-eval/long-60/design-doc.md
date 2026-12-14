# Cold-chain telemetry ingestion: design

Redesign of cold-chain telemetry ingestion, which today relies on end-of-shift CSV emails so missed temperature excursions are found too late.

> **Status at 01:00:07:** 4 decisions · 3 open questions · 3 action items

## Summary

Cold-chain telemetry ingestion replaces end-of-shift CSV emails with a live pipeline. Depot gateways convert units and send readings over HTTPS to an ingest API, which validates them and writes directly to TimescaleDB through a durable batch writer, with no Kafka; excursions are pushed to the operations console within 30 seconds. Still open: excursion threshold, retry window, and calibration drift representation.

## Requirements and constraints

**Goals**

- Temperature excursions must reach the operations console within 30 seconds. _(00:01:10)_
- Ingestion must preserve the device timestamp and calibration id for each reading. _(00:01:10)_

**Context**

- There are 6,000 sensors, with bursts of 900 readings per second during reconnects. _(00:02:05)_
- The staging run is still going; the first pass mostly warms the local cache, so the graph is noisy. _(00:11:10)_
- Logs from Tuesday show a few timeouts, none of which line up with the data loss report. _(00:11:25)_
- The test environment has not finished importing the anonymized dataset. _(00:12:25)_
- The chart includes a weekend batch that will not run during the pilot, so sizing should not use that peak. _(00:13:10)_
- The old runbook diagram is stale; the deployment has not changed since the last release. _(00:13:40)_
- The sample payload reports temperatures in Celsius. _(00:14:10)_
- The staging cluster is shared with the analytics group, so latency numbers are not representative. _(00:14:55)_
- The team is still validating the synthetic workload. _(00:14:25)_

## Architecture

```mermaid
flowchart LR
  n_cmp_telemetry_ingestion["Telemetry ingestion service"]
  n_cmp_operations_console(["Operations console"])
  n_cmp_depot_gateway{{"Depot gateways"}}
  n_cmp_timescaledb[("TimescaleDB")]
  n_cmp_device_registry["Existing device registry"]
  n_cmp_telemetry_ingestion -->|"push excursions"| n_cmp_operations_console
  n_cmp_telemetry_ingestion -->|"write readings"| n_cmp_timescaledb
  classDef tbd stroke-dasharray: 5 5,stroke:#b7791f,color:#7b5a12,fill:#fffaf0;
  classDef proposed stroke-dasharray: 3 3,stroke:#999,color:#777,fill:#f4f4f4;
```

- **Telemetry ingestion service**: Validates HTTPS readings, preserves device timestamp and calibration id, writes durably.
- **Operations console**: Shows temperature excursions to operations staff within 30 seconds.
- **Depot gateways**: Convert readings to base units at each depot and buffer them for eight hours.
- **TimescaleDB**: Stores incoming sensor readings with device timestamp and calibration id.
- **Existing device registry**: Keeps sensor provisioning in the existing device registry.

## Decisions

### Current architecture · context

_How does the system work today?_

- Note: The present system emails a CSV at shift end, so missed excursions are found too late. _(00:00:04)_

### Ingest path · decided

**Ingest API validates payload and sequence.** The ingest API validates payload and sequence number on each request. _(00:05:00)_

- Proposed: **HTTPS ingest from depot gateways to ingest API**: Depot gateways send readings over HTTPS to the ingest API; gateways buffer for eight hours. _(00:03:00)_
- Note: Depot gateways buffer readings for eight hours. _(00:03:00)_

### Stream transport · decided

**Ingest API writes to TimescaleDB via durable local batch writer.** The ingest API writes directly to TimescaleDB through a durable local batch writer, with no Kafka in the path. Why: replay measurements show Kafka is not justified for this volume and the team cannot support it. _(00:52:00)_

- Replaced: ~~Kafka after ingest, keyed by sensor id~~ by "Ingest API writes to TimescaleDB via durable local batch writer" at 00:52:00: replay measurements show Kafka is not justified for this volume and the team cannot support it.

### State storage · closed

_Where is latest sensor state written, and by what?_

- Considered: ~~Go consumer writes latest state to TimescaleDB~~, rejected at 00:52:00: no Kafka consumer; the ingest API writes through the durable batch writer.

### Duplicate handling · closed

_Where are duplicate deliveries handled?_

- Considered: ~~Consumer handles duplicate delivery~~, rejected at 00:52:00: consumer no longer exists after Kafka was removed.

### Current readings cache · closed

_Is a cache needed for current readings?_

- Considered: ~~Redis for current readings~~, rejected at 00:43:00: Redis has not helped in the load test.

### Kafka partitioning · closed

_How is the Kafka topic partitioned?_

- Considered: ~~One Kafka topic with 24 partitions~~, rejected at 00:52:00: Kafka removed from the design.

### Unit conversion · decided

**Unit conversion at the edge.** Any unit conversion is done at the edge. _(00:14:10)_

### Excursion threshold · open

_What threshold triggers an excursion?_

- Open: The threshold is not chosen; the team will wait for test results before picking it. _(00:15:10)_

### Retry window · open

_What retry window is used?_

- Open: The retry window has not been decided yet. _(00:15:40)_

### Sensor onboarding · decided

**Provisioning stays in existing device registry.** Sensor provisioning remains in the existing device registry. _(00:57:00)_

- Considered: ~~Fleet-enrollment service for onboarding sensors~~, rejected at 00:57:00: not needed; provisioning remains in the existing device registry.

### Alert payload · open

_How is calibration drift represented in the alert payload?_

- Open: It is undecided how metrology wants calibration drift represented in the alert payload. _(00:48:00)_
- Action: **Bea**: Ask metrology for the alert payload contract. (due next Wednesday)

## Open questions

- **Excursion threshold value** (Excursion threshold): The threshold is not chosen; the team will wait for test results before picking it. _(00:15:10)_
- **Retry window** (Retry window): The retry window has not been decided yet. _(00:15:40)_
- **Calibration drift representation in alert payload** (Alert payload): It is undecided how metrology wants calibration drift represented in the alert payload. _(00:48:00)_

## Action items

| Owner | Action | Due | Raised |
|---|---|---|---|
| Bea | Fix the typo in the dashboard legend separately. | — | 00:14:40 |
| Bea | Ask metrology for the alert payload contract. | next Wednesday | 00:48:30 |
| Cal | Run a reconnect replay comparison against the durable batch writer. | Friday | 00:49:00 |

## Changelog

- `00:05:00` Updated "Consumer handles duplicate delivery" (status: proposed → accepted; topic: top-state-storage → top-dedup). Reason: separate choice from state storage; accepted with the design
- `00:10:00` Updated "One Kafka topic with 12 partitions" (status: proposed → accepted; topic: top-stream-transport → top-kafka-partitioning). Reason: separate choice from transport; initial choice stands
- `00:28:00` Updated "One Kafka topic with 24 partitions" (title: One Kafka topic with 12 partitions → One Kafka topic with 24 partitions; detail: "Readings go through a single Kafka topic with 12 partitions, keyed by sensor ID." → "Readings go through a single Kafka topic with 24 partitions, keyed by sensor ID, accepted for the pilot after the replay benchmark."; reason: — → handles reconnect bursts). Reason: doubled from 12 to 24 for reconnect bursts
- `00:43:00` Updated "Redis for current readings" (title: Redis for current readings (optional) → Redis for current readings; detail: "Redis may hold current readings, optional until database load is observed." → "Redis is not added for current readings, since it did not help in the load test."; status: tentative → rejected). Reason: Redis has not helped in the load test
- `00:52:00` Updated "Consumer handles duplicate delivery" (status: accepted → rejected). Reason: consumer no longer exists after Kafka was removed
- `00:52:00` Updated "Go consumer writes latest state to TimescaleDB" (status: accepted → rejected). Reason: no Kafka consumer; the ingest API writes through the durable batch writer
- `00:52:00` Updated "One Kafka topic with 24 partitions" (status: accepted → rejected). Reason: Kafka removed from the design
- `00:57:00` Updated "Fleet-enrollment service for onboarding sensors" (status: proposed → rejected). Reason: not needed; provisioning remains in the existing device registry
