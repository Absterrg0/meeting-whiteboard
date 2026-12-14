# Meeting notes

Notes from team meetings, published by the Kakashi meeting service (meeting-whiteboard, `src/voice/publish.ts`). Vercel deploys this repo as a static site.

- `meetings/<slug>/` has one meeting: `meta.json`, `summary.md`, `summary.json`, `doc.md`, `state.json`, `events.json`, `diagram.mmd`, `transcript.json` and `transcript.md`. There is no audio and there are no Discord IDs.
- `site/build.mjs` builds `dist/`: one page per meeting at `/m/<slug>/`, and a root page that lists nothing. It has no dependencies.
- `site/assets/` is the viewer, bundled by meeting-whiteboard (`pnpm share:build`).
- `api/live/[slug].js` is a Vercel function: while a meeting is recording, its page polls `/api/live/<slug>.json`, which asks the meeting service for the live notes. It needs `KAKASHI_LIVE_URL` and `KAKASHI_LIVE_SECRET` in the Vercel project's environment variables; without them the page shows "recording in progress" as before.

The service pushes twice per meeting: when recording starts, and when the notes are final. Every file except `meetings/` is copied from meeting-whiteboard's `share/` on each publish, so edit it there.

The slug is the only protection: anyone with a meeting's link can read it. To take a meeting down, delete its directory and push.

Build locally: `npm run build`, then serve `dist/`.
