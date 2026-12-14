# ASR bake-off: Anthropic spend (notes calls only)

Cap: 2.00 USD. Costs are the service's own usage accounting (usage.json, list price).

| # | Call | Transcript | Cost USD | Running total |
|---|---|---|---|---|
| 1 | notes m1-standup | script (no ASR) | 0.0331 | 0.0331 |
| 2 | notes m2-planning | script (no ASR) | 0.0394 | 0.0725 |
| 3 | notes m3-customer | script (no ASR) | 0.0283 | 0.1008 |
| 4 | notes m4-technical | script (no ASR) | 0.0674 | 0.1682 |
| 5 | notes m1-standup | today | 0.0344 | 0.2026 |
| 6 | notes m1-standup | hinglish-gaps | 0.0315 | 0.2341 |
| 7 | notes m1-standup | conformer-gaps | 0.0453 | 0.2794 |
| 8 | notes m2-planning | today | 0.0653 | 0.3447 |
| 9 | notes m2-planning | conformer-gaps | 0.058 | 0.4027 |
| 10 | notes m2-planning | hinglish-gaps | 0.0426 | 0.4453 |
| 11 | notes m1-standup | large-v3-gaps | 0.044 | 0.4893 |
| 12 | notes m3-customer | hinglish-gaps | 0.0303 | 0.5196 |
| 13 | notes m3-customer | today | 0.0308 | 0.5504 |
| 14 | notes m1-standup | groq-turbo-en | 0.0416 | 0.592 |
| 15 | notes m2-planning | groq-turbo-en | 0.0382 | 0.6302 |
| 16 | notes m3-customer | groq-turbo-en | 0.032 | 0.6622 |
| 17 | notes m1-standup | groq-large-v3-hi | 0.0335 | 0.6957 |
| 18 | notes m2-planning | groq-large-v3-hi | 0.0406 | 0.7363 |
| 19 | notes m3-customer | groq-large-v3-hi | 0.0279 | 0.7642 |
| 20 | notes m4-technical | groq-large-v3-hi | 0.0731 | 0.8373 |
| 21 | notes m2-planning | large-v3-gaps | 0.0643 | 0.9016 |
| 22 | notes m4-technical | groq-turbo-en-svcfinal | 0.0653 | 0.9669 |
| 23 | notes m4-technical | today | 0.063 | 1.0299 |
| 24 | notes m1-standup | groq-turbo-en-vocab-clip10 | 0.0435 | 1.0734 |
| 25 | notes m2-planning | groq-turbo-en-vocab-clip10 | 0.0414 | 1.1148 |
| 26 | notes m3-customer | groq-turbo-en-vocab-clip10 | 0.0294 | 1.1442 |
| 27 | notes m4-technical | groq-turbo-en-vocab-clip10 | 0.0742 | 1.2184 |

# Live-doc cost test: Anthropic spend (7 December 2026)

Cap: 1.50 USD for the whole test, retries included. Every cost is computed from the token counts
in the API responses (input, output, cache read, cache write) at list prices: Sonnet 5.5 $2 / $10
/ $0.10 / $2.50 per million, Haiku 5.5 $0.10 / $0.50 / $0.01 / $0.125 (prompts up to 100k
tokens), as listed on the pricing page on 7 December 2026. Per-call logs:
`~/bake/livedoc/runs/<run>/calls.jsonl`. Each replay ran with a hard stop at its budget.

| # | Run | Estimate before | Budget stop | Calls | Cost USD | Running total |
|---|---|---|---|---|---|---|
| 1 | Config 1 (Groq packed clips, LIVE_BATCH_SECONDS=5), m1-standup | 0.20 | 0.25 | 48 | 0.2238 | 0.2238 |
| 2 | Config 1, m2-planning | 0.46 | 0.50 | 79 | 0.4099 | 0.6337 |
| 3 | Config 2 (Groq packed clips, LIVE_BATCH_SECONDS=0.6), m1-standup | 0.26 | 0.30 | 51 | 0.2101 | 0.8438 |
| 4 | Config 2, m2-planning | 0.43 | 0.52 | 81 | 0.4227 | 1.2665 |
| 5 | Notes call (`notes.ts --no-retry`), m4-technical, Groq packed-clip transcript | 0.075 | one attempt | 1 | 0.0690 | 1.3355 |

Total spent on this test: **1.3355 USD** of the 1.50 cap (four replays 1.2665, one notes call 0.0690). No call failed and no usage-limit or billing error occurred. Configuration 3 (today's local lines) was not replayed: after the four replays, 0.23 USD was left, less than one replay of m1 with it would cost (about 0.30).

# Live-doc batch test: Anthropic spend (7 December 2026, `LIVEDOC-BATCH.md`)

Cap: 4.00 USD for this task, retries included. Same pricing and method as the section above:
every cost is computed from the token counts in the API responses, per call, in
`~/bake/livedoc/runs/<run>/calls.jsonl`. Each replay runs with a hard stop at its budget.

| # | Run | Estimate before | Budget stop | Calls | Cost USD | Running total |
|---|---|---|---|---|---|---|
| 1 | Step 1, plain `LIVE_BATCH_SECONDS=120`, m1-standup | 0.25 | 0.35 | 9 | 0.0978 | 0.0978 |
| 2 | Step 1, plain `LIVE_BATCH_SECONDS=120`, m2-planning | 0.20 | 0.35 | 13 | 0.1384 | 0.2362 |
| 3 | Baseline `LIVE_BATCH_SECONDS=0.6`, adv-flipflop (dev) | 0.53 | 0.70 | 128 | 0.5887 | 0.8249 |
| 4 | E1 (120 s, batch prompt, batched tool, no consolidation, no final correction), m1-standup | 0.10 | 0.25 | 7 | 0.0640 | 0.8889 |
| 5 | E1, m2-planning | 0.12 | 0.25 | 12 | 0.0895 | 0.9784 |
| 6 | E1, adv-flipflop | 0.16 | 0.30 | 21 | 0.1324 | 1.1108 |
| 7 | E2 (E1 with `LIVE_BATCH_SECONDS=100`), m1-standup and m2-planning | 0.18 | 0.35 | 20 | 0.1573 | 1.2681 |
| 8 | E2, adv-flipflop | 0.15 | 0.30 | 25 | 0.1266 | 1.3947 |
| 9 | E2 held-out, m3-customer and m4-technical | 0.40 | 0.60 | 44 | 0.3787 | 1.7734 |
| 10 | E2 held-out, adv-interleaved and long-60 | 0.55 | 0.70 | 78 | 0.3334 | 2.1068 |
| 11 | Baseline 0.6, adv-interleaved (held-out) | 0.65 | 0.80 | 128 | 0.5516 | 2.6584 |
| 12 | Baseline 0.6, m3-customer (held-out) | 0.30 | 0.40 | 68 | 0.2814 | 2.9398 |

Total spent on this task: **2.9398 USD** of the 4.00 cap (twelve replays). The token counts that
compared separate tool calls with JSON lines came from the token-counting endpoint, which is free.
No call failed with a usage-limit or billing error. Baselines at 0.6 for m4 (about 1.25) and
long-60 (about 1.60) were not run: after the held-out run either would have passed the cap.
