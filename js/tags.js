// Release tag schemes.
//
// Old (phase 0, still published): radar-puffin-vX.Y.Z, radar-puffin-build-<id>,
//   radar-puffin-nightly-<id>.
// Product-neutral (phase 1, accepted here before any publisher switches):
//   libreecho-vX.Y.Z, libreecho-build-<id>, libreecho-nightly-<id>.
//
// Asset names never come from the tag. They are `libreecho-<slug>-<version or
// build id>`, so an old tag and its new equivalent name the same assets. This
// module is the only place that strips a tag prefix.

export const TAG_PATTERN = /^(?:radar-puffin|libreecho)-(?<kind>v\d+\.\d+\.\d+|nightly-[0-9a-f-]+|build-[0-9a-f-]+)$/;

const LEGACY_SLUG = "radar-puffin";

/** The `kind` part of a recognised tag (`v0.15.0`, `build-…`, `nightly-…`), or null. */
export function tagSuffix(tag) {
  return TAG_PATTERN.exec(String(tag ?? ""))?.groups?.kind ?? null;
}

/** True for any tag of either scheme. */
export function isReleaseTag(tag) {
  return tagSuffix(tag) !== null;
}

/** A stable release tag (either scheme), not a dev or nightly build. */
export function isStableReleaseTag(tag) {
  return /^v\d+\.\d+\.\d+$/.test(tagSuffix(tag) ?? "");
}

/**
 * The asset prefix for a release. Recognised tags derive it from the slug and
 * the version or build id; anything else keeps the historical `libreecho-<tag>`
 * so unrecognised input behaves exactly as before.
 */
export function assetPrefix(tag, slug = LEGACY_SLUG) {
  const suffix = tagSuffix(tag);
  return suffix === null ? `libreecho-${tag}` : `libreecho-${slug}-${suffix}`;
}
