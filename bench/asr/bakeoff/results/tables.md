## Part 2 per call

| Setup | Call | Final facts | Final WER | Final WER, script-neutral | Final CER | Final CER, script-neutral | Final Hindi CER | Live facts | Live WER | Live WER, script-neutral | Live Hindi CER | Notes checks |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| today | m1 | 20/21 | 20.3 | 9.2 | 17.6 | 9.8 | 26.2 | 19/21 | 26.7 | 16.9 | 25.9 | 11/11 |
| today | m2 | 22/22 | 13.6 | 7.9 | 10.8 | 7.1 | 12.2 | 20/22 | 22.5 | 17.1 | 19.9 | 12/12 |
| today | m3 | 19/19 | 7.3 | 4.5 | 6.0 | 5.0 | 53.3 | 19/19 | 14.4 | 11.8 | 43.3 | 12/12 |
| today | m4 | 35/37 | 14.9 | 10.1 | 12.0 | 8.8 | 12.1 | 31/37 | 23.3 | 16.6 | 18.9 | 15/15 |
| hinglish-gaps | m1 | 19/21 | 14.4 | 6.7 | 9.7 | 4.2 | 18.0 | 19/21 | 14.4 | 6.7 | 18.0 | 10/11 |
| hinglish-gaps | m2 | 22/22 | 10.8 | 5.2 | 7.5 | 3.5 | 12.9 | 22/22 | 10.8 | 5.2 | 12.9 | 12/12 |
| hinglish-gaps | m3 | 19/19 | 11.3 | 6.1 | 7.7 | 4.8 | 138.3 | 19/19 | 11.3 | 6.1 | 138.3 | 12/12 |
| large-v3-gaps | m1 | 20/21 | 25.4 | 13.1 | 22.7 | 12.7 | 35.3 | 20/21 | 25.4 | 13.1 | 35.3 | 10/11 |
| large-v3-gaps | m2 | 19/22 | 19.1 | 11.3 | 16.4 | 10.5 | 23.1 | 19/22 | 19.1 | 11.3 | 23.1 | 12/12 |
| conformer-gaps | m1 | 16/21 | 43.6 | 20.0 | 42.3 | 18.5 | 79.2 | 16/21 | 43.6 | 20.0 | 79.2 | 10/11 |
| conformer-gaps | m2 | 17/22 | 42.8 | 20.7 | 43.7 | 22.1 | 92.0 | 17/22 | 42.6 | 20.5 | 91.6 | 12/12 |
| conformer-gaps | m3 | 19/19 | 16.7 | 12.6 | 12.8 | 11.3 | 126.7 | 19/19 | 15.9 | 11.8 | 126.7 |  |
| groq-turbo-en | m1 | 20/21 | 16.2 | 7.3 | 12.4 | 5.9 | 17.9 | 18/21 | 17.1 | 8.5 | 18.6 | 10/11 |
| groq-turbo-en | m2 | 22/22 | 12.0 | 8.2 | 9.2 | 6.8 | 7.9 | 20/22 | 18.1 | 13.6 | 14.8 | 12/12 |
| groq-turbo-en | m3 | 19/19 | 6.2 | 4.7 | 4.8 | 4.7 | 10.8 | 19/19 | 7.3 | 5.4 | 4.2 | 12/12 |
| groq-turbo-en-svcfinal | m1 | 20/21 | 17.2 | 8.0 | 13.2 | 6.6 | 18.8 |  |  |  |  |  |
| groq-turbo-en-svcfinal | m4 | 35/37 | 15.0 | 11.0 | 11.3 | 9.2 | 9.9 |  |  |  |  | 15/15 |
| groq-turbo-en-vocab-clip10 | m1 | / |  |  |  |  |  | 20/21 | 17.4 | 8.8 | 20.3 | 11/11 |
| groq-turbo-en-vocab-clip10 | m2 | / |  |  |  |  |  | 22/22 | 13.8 | 8.5 | 10.9 | 12/12 |
| groq-turbo-en-vocab-clip10 | m3 | / |  |  |  |  |  | 19/19 | 5.9 | 4.3 | 4.2 | 12/12 |
| groq-turbo-en-vocab-clip10 | m4 | / |  |  |  |  |  | 36/37 | 16.1 | 11.7 | 11.0 | 15/15 |
| groq-turbo-en-vocab-clip20 | m1 | / |  |  |  |  |  | 21/21 | 14.7 | 8.2 | 14.4 |  |
| groq-turbo-en-vocab-clip20 | m2 | / |  |  |  |  |  | 22/22 | 12.5 | 8.2 | 8.6 |  |
| groq-turbo-en-vocab-clip20 | m3 | / |  |  |  |  |  | 19/19 | 5.5 | 4.0 | 5.0 |  |
| groq-turbo-en-vocab-clip20 | m4 | / |  |  |  |  |  | 35/37 | 16.3 | 11.5 | 11.2 |  |
| groq-turbo-en-vocab | m1 | 21/21 | 15.1 | 7.1 | 11.6 | 6.1 | 15.8 | 21/21 | 19.3 | 13.5 | 20.4 |  |
| groq-turbo-en-vocab | m2 | 21/22 | 21.0 | 17.2 | 15.9 | 14.1 | 21.5 | 22/22 | 12.0 | 8.1 | 8.8 |  |
| groq-turbo-en-vocab | m3 | 19/19 | 8.7 | 4.8 | 7.2 | 5.4 | 100.0 | 19/19 | 6.0 | 4.4 | 14.2 |  |
| groq-turbo-en-vocab | m4 | 33/37 | 22.2 | 18.2 | 17.6 | 15.6 | 21.4 | 35/37 | 15.6 | 11.0 | 10.9 |  |
| groq-turbo-hi-vocab | m1 | 21/21 | 15.7 | 6.8 | 12.4 | 5.8 | 17.8 |  |  |  |  |  |
| groq-turbo-hi-vocab | m2 | 21/22 | 22.7 | 19.0 | 18.2 | 16.1 | 25.1 |  |  |  |  |  |
| groq-turbo-hi-vocab | m3 | 19/19 | 9.4 | 6.2 | 7.5 | 6.3 | 100.0 |  |  |  |  |  |
| groq-turbo-hi-vocab | m4 | 34/37 | 23.8 | 19.8 | 19.1 | 17.2 | 24.0 |  |  |  |  |  |
| groq-large-v3-hi | m1 | 21/21 | 18.4 | 7.6 | 18.6 | 9.3 | 28.2 | 19/21 | 23.6 | 10.2 | 39.3 | 11/11 |
| groq-large-v3-hi | m2 | 21/22 | 13.1 | 8.7 | 12.3 | 8.2 | 14.9 | 20/22 | 17.6 | 10.8 | 26.7 | 12/12 |
| groq-large-v3-hi | m3 | 19/19 | 27.2 | 24.9 | 21.3 | 19.4 | 424.2 | 19/19 | 21.6 | 19.1 | 275.8 | 11/12 |
| groq-large-v3-hi | m4 | 29/37 | 17.5 | 11.0 | 16.1 | 10.3 | 20.7 | 28/37 | 20.8 | 13.1 | 26.5 | 13/15 |
| groq-large-v3-hi-vocab | m1 | 20/21 | 18.6 | 7.4 | 17.6 | 8.0 | 29.0 | 19/21 | 20.5 | 9.0 | 30.7 |  |
| groq-large-v3-hi-vocab | m2 | 19/22 | 28.1 | 22.4 | 25.4 | 20.3 | 30.6 | 21/22 | 16.2 | 9.7 | 22.0 |  |
| groq-large-v3-hi-vocab | m3 | 19/19 | 7.1 | 5.4 | 5.8 | 5.4 | 41.7 | 19/19 | 13.1 | 10.9 | 230.0 |  |
| groq-large-v3-hi-vocab | m4 | 28/37 | 27.1 | 21.2 | 24.4 | 19.6 | 29.3 | 30/37 | 19.2 | 12.0 | 23.6 |  |

## Part 2 totals, every call each setup finished

| Setup | Calls | Final facts | Mean final WER | Mean final WER, script-neutral | Mean final Hindi CER (not m3) | Live facts | Mean live WER | Mean live WER, script-neutral | Notes checks |
|---|---|---|---|---|---|---|---|---|---|
| today | m1, m2, m3, m4 | 96/99 | 14.0 | 7.9 | 16.8 | 89/99 | 21.7 | 15.6 | 50/50 (4 calls) |
| hinglish-gaps | m1, m2, m3 | 60/62 | 12.1 | 6.0 | 15.5 | 60/62 | 12.1 | 6.0 | 34/35 (3 calls) |
| large-v3-gaps | m1, m2 | 39/43 | 22.2 | 12.2 | 29.2 | 39/43 | 22.2 | 12.2 | 22/23 (2 calls) |
| conformer-gaps | m1, m2, m3 | 52/62 | 34.4 | 17.8 | 85.6 | 52/62 | 34.0 | 17.5 | 22/23 (2 calls) |
| groq-turbo-en | m1, m2, m3 | 61/62 | 11.5 | 6.7 | 12.9 | 57/62 | 14.2 | 9.1 | 34/35 (3 calls) |
| groq-turbo-en-svcfinal | m1, m4 | 55/58 | 16.1 | 9.5 | 14.3 | 0/0 |  |  | 15/15 (1 calls) |
| groq-turbo-en-vocab | m1, m2, m3, m4 | 94/99 | 16.8 | 11.9 | 19.6 | 97/99 | 13.2 | 9.2 |  |
| groq-turbo-hi-vocab | m1, m2, m3, m4 | 95/99 | 17.9 | 13.0 | 22.3 | 0/0 |  |  |  |
| groq-large-v3-hi | m1, m2, m3, m4 | 90/99 | 19.1 | 13.1 | 21.3 | 86/99 | 20.9 | 13.3 | 47/50 (4 calls) |
| groq-large-v3-hi-vocab | m1, m2, m3, m4 | 86/99 | 20.2 | 14.1 | 29.6 | 89/99 | 17.2 | 10.4 |  |

## Part 2 totals, m1 to m3 only (the calls every setup finished)

| Setup | Calls | Final facts | Mean final WER | Mean final WER, script-neutral | Mean final Hindi CER (not m3) | Live facts | Mean live WER | Mean live WER, script-neutral | Notes checks |
|---|---|---|---|---|---|---|---|---|---|
| today | m1, m2, m3 | 61/62 | 13.8 | 7.2 | 19.2 | 58/62 | 21.2 | 15.3 | 35/35 (3 calls) |
| hinglish-gaps | m1, m2, m3 | 60/62 | 12.1 | 6.0 | 15.5 | 60/62 | 12.1 | 6.0 | 34/35 (3 calls) |
| large-v3-gaps | m1, m2 | 39/43 | 22.2 | 12.2 | 29.2 | 39/43 | 22.2 | 12.2 | 22/23 (2 calls) |
| conformer-gaps | m1, m2, m3 | 52/62 | 34.4 | 17.8 | 85.6 | 52/62 | 34.0 | 17.5 | 22/23 (2 calls) |
| groq-turbo-en | m1, m2, m3 | 61/62 | 11.5 | 6.7 | 12.9 | 57/62 | 14.2 | 9.1 | 34/35 (3 calls) |
| groq-turbo-en-svcfinal | m1 | 20/21 | 17.2 | 8.0 | 18.8 | 0/0 |  |  |  |
| groq-turbo-en-vocab | m1, m2, m3 | 61/62 | 14.9 | 9.7 | 18.6 | 62/62 | 12.4 | 8.7 |  |
| groq-turbo-hi-vocab | m1, m2, m3 | 61/62 | 16.0 | 10.7 | 21.4 | 0/0 |  |  |  |
| groq-large-v3-hi | m1, m2, m3 | 61/62 | 19.6 | 13.7 | 21.5 | 58/62 | 20.9 | 13.4 | 34/35 (3 calls) |
| groq-large-v3-hi-vocab | m1, m2, m3 | 58/62 | 17.9 | 11.7 | 29.8 | 59/62 | 16.6 | 9.9 |  |

## Part 1

| Setup | Mode | Segments | WER | CER | WER, translit | WER, script-neutral | English terms kept (any script) | Empty |
|---|---|---|---|---|---|---|---|---|
| groq-large-v3-hi | final | 131 | 33.2 | 27.2 | 30.2 | 19.7 | 87.2 | 0 |
| groq-turbo-en | final | 131 | 29.6 | 19.6 | 26.8 | 14.8 | 92.5 | 0 |
| memory | final | 131 | 34.9 | 23.9 | 31.8 | 20.4 | 93.0 | 0 |
| today | final | 131 | 35.0 | 24.0 | 31.8 | 20.4 | 93.0 | 0 |
| conformer | live | 131 | 67.9 | 60.2 | 66.3 | 55.9 | 33.2 | 1 |
| groq-large-v3-hi | live | 131 | 48.4 | 39.1 | 45.5 | 35.4 | 71.7 | 0 |
| hinglish | live | 131 | 41.3 | 36.4 | 40.4 | 31.2 | 86.1 | 0 |
| large-v3 | live | 131 | 54.6 | 44.6 | 51.9 | 41.8 | 73.3 | 1 |
| today | live | 131 | 55.7 | 43.0 | 53.1 | 41.3 | 79.9 | 0 |

## Speed

| Setup | Mode | Threads | Audio s | Wall s | RTF | CPU-s per audio-s | Effective CPUs (8 busy procs) before / after | Mean steal % | Peak RSS MB |
|---|---|---|---|---|---|---|---|---|---|
| today | live | 6 | 96.0 | 345.9 | 3.603 | 2.005 | 2.16 / 1.87 | 27 | 1951 |
| today | final | 6 | 96.0 | 260.0 | 2.708 | 2.252 | 1.94 / 3.4 | 27 | 2047 |
| conformer | live | 6 | 96.0 | 109.9 | 1.145 | 2.025 | 3.16 / 3.86 | 33 | 2671 |
| conformer | final | 6 | 96.0 | 47.8 | 0.498 | 1.449 | 3.87 / 7.93 | 23 | 2963 |
| large-v3 | live | 6 | 96.0 | 82.4 | 0.859 | 3.738 | 7.84 / 7.96 | 0 | 3649 |
| large-v3 | final | 6 | 96.0 | 129.2 | 1.346 | 5.859 | 7.92 / 7.96 | 0 | 4380 |
| hinglish | live | 6 | 96.0 | 68.0 | 0.708 | 3.092 | 7.95 / 7.96 | 0 | 3659 |
| hinglish | final | 6 | 96.0 | 108.2 | 1.127 | 4.882 | 7.96 / 7.97 | 0 | 4303 |
| today | live | 6 | 96.0 | 31.4 | 0.327 | 1.476 | 7.97 / 7.96 | 0 | 1957 |
| today | final | 6 | 96.0 | 34.9 | 0.364 | 1.641 | 7.96 / 7.94 | 0 | 2047 |
| today | live | 2 | 96.0 | 39.2 | 0.408 | 0.825 | 7.97 / 7.96 | 0 | 1958 |
| today | final | 2 | 96.0 | 46.8 | 0.488 | 0.964 | 7.96 / 7.96 | 0 | 2040 |

## Groq live clip sizes

| Clip size | Calls | Requests | Requests per call-hour | Billed s per call-hour | Request latency p50 / p90 s | Lag per second of speech p50 / p90 s | Lag of a clip's last words p50 / p90 s | Live facts | Mean live WER | Mean live WER, script-neutral |
|---|---|---|---|---|---|---|---|---|---|---|
| 10 s | 4 | 398 | 465 | 4794 | 0.33 / 0.37 | 5.4 / 9.5 | 0.9 / 6.1 | 97/99 | 13.3 | 8.3 |
| 20 s | 4 | 268 | 313 | 3877 | 0.35 / 0.42 | 12.5 / 19.2 | 5.8 / 15.7 | 97/99 | 12.2 | 8.0 |
| 30 s | 4 | 211 | 246 | 3702 | 0.34 / 0.42 | 19.8 / 29.0 | 5.5 / 25.2 | 97/99 | 13.2 | 9.2 |

## Groq usage

| Model | Phase | Requests | Audio s sent | Billed s | 429s |
|---|---|---|---|---|---|
| whisper-large-v3 | final | 45 | 5269 | 5269 | 0 |
| whisper-large-v3 | live | 214 | 2815 | 3212 | 3 |
| whisper-large-v3 | svc-final | 187 | 3658 | 3696 | 18 |
| whisper-large-v3 | svc-live | 793 | 3322 | 8081 | 49 |
| whisper-large-v3-turbo | final | 57 | 7942 | 7942 | 0 |
| whisper-large-v3-turbo | live | 879 | 8260 | 10612 | 2 |
| whisper-large-v3-turbo | svc-final | 193 | 3713 | 3773 | 0 |
| whisper-large-v3-turbo | svc-live | 305 | 1223 | 3107 | 8 |
| whisper-large-v3 | **all** | 1239 | 15064 | 20257 | 70 |
| whisper-large-v3-turbo | **all** | 1434 | 21138 | 25435 | 10 |

