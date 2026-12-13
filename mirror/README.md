# Release download mirror (`dl.libreecho.org`)

The browser installer cannot read GitHub release downloads directly (no CORS
headers), so it fetches them from `https://dl.libreecho.org/<tag>/<asset>`.

| Piece | Where |
|---|---|
| Worker `libreecho-dl` (custom domain `dl.libreecho.org`) | `mirror/worker/` |
| Private R2 bucket `libreecho-releases` (WEUR, no public `r2.dev` URL) | Cloudflare account |
| Sync job: GitHub releases → R2 | `.github/workflows/sync-r2-mirror.yml` |

The Worker serves `<tag>/<asset>` from R2 when present (`X-LibreEcho-Source: r2`)
and otherwise passes the request through to the GitHub release
(`X-LibreEcho-Source: github`), adding CORS only for the installer origins. It
accepts GET/HEAD/OPTIONS for `radar-puffin-*` and `libreecho-*` tags only,
and has logs disabled.

It also serves the dashboard's LibreEcho News feed: `/news/news-v1.json` proxies
the `news-v1.json` asset of the `news-feed` release on GitHub (published by
LibreEcho's **Publish LibreEcho News feed** workflow), uncached and never from
R2, like the mutable `latest` and dev-pointer paths.

The mirror is untrusted transport: the installer checks every file against the
release's `SHA256SUMS` and GitHub's asset digests, and the sync job checks each
download against `SHA256SUMS` before upload.

## Sync job

Runs every 3 hours and on demand (optionally for one tag). It keeps the newest 3
`radar-puffin-*` and `libreecho-*` releases plus the newest stable `vX.Y.Z`, deletes other tags
from the bucket, and fails if the bucket exceeds 9 GiB (the free tier is 10 GB).
A release counts as mirrored once its `.mirror-complete` marker exists, so an
interrupted upload is retried.

Secrets (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) are an
R2 S3 credential scoped to object read/write on this bucket only.

## Device OTA routing (Radar, Biscuit and Lidar)

- Dev discovery: `/download/<slug>-dev-channel/release-pointer.txt` and
  `release-pointer-v3.txt`, where `<slug>` is `radar-puffin`, `biscuit` or `lidar`.
- Stable discovery: `/latest/download/<asset>`, including Lidar stable OTA assets.
- Both discovery routes always fetch GitHub directly, bypass R2 and request
  zero edge-cache TTL; successful responses use `Cache-Control: no-store`.
- Tagged delivery: `/<tag>/<asset>` or `/download/<tag>/<asset>`. Lidar assets
  keep their `libreecho-lidar-*` names under shared `radar-puffin-build-*` tags
  (and the existing `radar-puffin-*` / `libreecho-*` tag schemes); there is no
  `lidar-build-*` tag scheme. Asset names are never derived from the tag.
- Tagged v3 manifests/signatures, feature payloads/runtime metadata and
  target-specific `libreecho-lidar-*-SHA256SUMS` follow the same R2-first,
  GitHub-fallback path as OTA tarballs. Successful tagged responses are cached
  for one day. Missing assets and upstream errors are returned with `no-store`.
- The Worker does not authenticate releases or verify signatures/checksums;
  clients must perform their normal signed-manifest/hash verification.

Run the isolated Worker route/cache tests (Node built-ins only):

```bash
node --test mirror/worker/test_worker.mjs
```

These execute the real Worker fetch handler with mocked GitHub/R2 transport;
no network, bucket writes, deployment or hardware is involved. They are not
proof that the corresponding Lidar release assets have been published.

**Deployment gate:** this source change does not deploy the Worker. After
review/merge, an authorized operator must explicitly deploy `libreecho-dl` and
verify Lidar dev/v3 pointers, stable discovery and a signed Lidar candidate's
manifest, feature and checksum URLs on `dl.libreecho.org`, including cache
headers and client verification. Product owns publication and R2 sync workflow
changes; Platform owns device-client verification. No release publication or
hardware update is authorized by these host tests.

## Deploying the Worker

```bash
cd mirror/worker
CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… npx wrangler@4 deploy
```

`mirror/` is excluded from the Pages artifact.
