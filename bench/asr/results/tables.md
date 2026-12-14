| Model | Set | Pass | Audio | RTF (6 threads) | Per-utterance time p50 / max | WER | CER | English terms kept | Script of output words | Peak RSS |
|---|---|---|---|---|---|---|---|---|---|---|
| large-v3-turbo | english | live | 4.8 min | 0.29 | 2.37 s / 5.32 s | 7.0% | 2.7% |  | latin 98%, other 2% | 1.90 GB |
| large-v3-turbo | english | final | 4.8 min | 0.54 |  | 8.1% | 3.5% |  | latin 98%, other 2% | 2.17 GB |
| large-v3-turbo | hindi | live | 5.6 min | 0.32 | 3.27 s / 6.59 s | 34.7% | 16.9% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | 1.97 GB |
| large-v3-turbo | hindi | final | 5.6 min | 0.47 |  | 34.5% | 19.4% |  | devanagari 94%, latin 4%, other 2% | 2.05 GB |
| large-v3-turbo | mixed | live | 3.2 min | 0.27 | 1.67 s / 4.34 s | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | 1.82 GB |
| large-v3-turbo | mixed | final | 3.2 min | 0.34 |  | 45.5% | 34.1% | 63.2% | devanagari 70%, latin 28%, other 2% | 2.04 GB |
| small | english | live | 4.8 min | 0.22 | 1.4 s / 5.92 s | 62.8% | 53.2% |  | latin 59%, devanagari 40%, other 1% | 0.70 GB |
| small | english | final | 4.8 min | 0.12 |  | 11.9% | 6.1% |  | latin 99%, other 1% | 0.86 GB |
| small | hindi | live | 5.6 min | 0.19 | 1.88 s / 6.27 s | 56.4% | 27.8% |  | devanagari 100% | 0.79 GB |
| small | hindi | final | 5.6 min | 0.75 |  | 77.7% | 56.5% |  | devanagari 58%, latin 41%, other 1% | 1.26 GB |
| small | mixed | live | 3.2 min | 0.26 | 1.38 s / 3.78 s | 81.8% | 66.7% | 4.3% | devanagari 96%, latin 2%, other 2% | 0.70 GB |
| small | mixed | final | 3.2 min | 0.83 |  | 84.3% | 68.1% | 37.6% | latin 63%, devanagari 34%, other 3% | 1.26 GB |

| Variant (turbo) | Set | RTF | WER | CER | English terms kept | Script of output words | Detected |
|---|---|---|---|---|---|---|---|
| live: default | english | 0.29 | 7.0% | 2.7% |  | latin 98%, other 2% | en 30 |
| live: fullwindow | english | 0.58 | 11.7% | 6.0% |  | latin 94%, devanagari 4%, other 2% | en 30 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: fullwindow | mixed | 0.87 | 45.7% | 33.7% | 75.2% | devanagari 68%, latin 29%, other 2% | hi 30 |
| live: default | hindi | 0.32 | 34.7% | 16.9% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | hi 30 |
| live: autolang | hindi | 0.25 | 34.7% | 17.0% |  | devanagari 90%, arabic 5%, latin 2%, other 2% | hi 22, ur 8 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: autolang | mixed | 0.27 | 48.8% | 35.5% | 73.5% | devanagari 64%, latin 33%, other 2%, arabic 1% | hi 23, ur 7 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: padfeatures | mixed | 0.29 | 57.3% | 42.9% | 73.5% | devanagari 65%, latin 32%, other 2% | hi 29, en 1 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: novocab | mixed | 0.27 | 56.5% | 40.9% | 50.4% | devanagari 74%, latin 23%, other 3% | hi 30 |
| live: default | mixed | 0.27 | 49.3% | 35.2% | 72.6% | devanagari 65%, latin 33%, other 2% | hi 30 |
| live: hi-only | mixed | 0.27 | 50.4% | 36.5% | 73.5% | devanagari 65%, latin 33%, other 2% | hi 30 |
| final: default | english | 0.54 | 8.1% | 3.5% |  | latin 98%, other 2% | en 30 |
| final: context | english | 0.57 | 8.3% | 3.8% |  | latin 98%, other 2% | en 30 |
| final: default | hindi | 0.47 | 34.5% | 19.4% |  | devanagari 94%, latin 4%, other 2% | hi 29, None 1 |
| final: context | hindi | 0.52 | 36.7% | 20.9% |  | devanagari 95%, latin 3%, other 2% | hi 29, None 1 |
| final: default | mixed | 0.34 | 45.5% | 34.1% | 63.2% | devanagari 70%, latin 28%, other 2% | None 16, hi 14 |
| final: context | mixed | 0.34 | 47.9% | 36.1% | 65.0% | devanagari 70%, latin 28%, other 2% | hi 16, None 14 |
