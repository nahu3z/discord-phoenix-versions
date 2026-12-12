# Discord Phoenix Version History

A small Cloudflare Worker that tracks published Discord Phoenix builds
(Windows x64, development channel) and shows them on a history page:
version, release date, and size. It stores **metadata only** — no
binaries are ever downloaded.

## How it works

- A **cron trigger** runs every 30 minutes (`src/index.ts`).
- Each run fetches Discord's update manifest to learn the latest build,
  then sends `HEAD` requests to the distribution URLs of any newer build
  numbers to read their `Last-Modified` timestamp and size.
- Records are kept in a **KV namespace**, newest discoveries appended by
  the collector, and rendered at `/` as a table. The same data is exposed
  as JSON at `/api/versions`.
- Release times are the upload timestamps reported by Discord's servers,
  not announcement times.

## Development

```sh
npm install
npm run dev        # wrangler dev (local)
npm run typecheck  # tsc --noEmit
```

## Backfilling history (one time)

The collector only records builds from its first run onward. To seed the
history of already-published builds, probe the retained distributions:

```sh
npm run backfill   # writes seed/versions.json
npx wrangler kv key put --binding VERSIONS "versions:v1" --path seed/versions.json
```

## Deployment

```sh
npm run deploy     # wrangler deploy
```

### Automatic deploys from GitHub (Workers Builds)

1. Push this repository to GitHub.
2. In the Cloudflare dashboard, open **Workers & Pages → Create → Import repository**
   and connect the repo.
3. Use these settings:
   - Build command: `npm run build`
   - Deploy command: `npx wrangler deploy`
4. Every push to the default branch then builds and deploys automatically.

The KV namespace and cron trigger are declared in `wrangler.jsonc`, so no
dashboard configuration is needed beyond connecting the repository. Note
that the KV **data** lives in Cloudflare at runtime; it is not stored in
the repository.

## Project layout

- `src/index.ts` — the Worker: collector, `/api/versions`, and the page.
- `scripts/backfill.mjs` — one-time historical probe (HEAD requests only).
- `wrangler.jsonc` — Worker name, KV binding, and cron schedule.
