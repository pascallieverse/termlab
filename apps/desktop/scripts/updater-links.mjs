// Points the release's latest.json at the files' download links.
//
// tauri-action writes each package's API link (api.github.com/…/releases/assets/<id>) into
// latest.json. GitHub allows 60 of those requests an hour per IP address without a token,
// so installed copies behind a busy address (an office, a VPN) got "403 Forbidden" when
// they downloaded an update. The download links (github.com/…/releases/download/…) have
// no such limit. Run after every build of the release has uploaded its packages:
//
//   GH_TOKEN=… node scripts/updater-links.mjs <owner/repo> <release id> <tag>

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const [repo, givenId, tag] = process.argv.slice(2);
if (!repo || !tag) {
  console.error("usage: updater-links.mjs <owner/repo> <release id> <tag>");
  process.exit(2);
}

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 << 20 });

// The id may be empty (the draft job didn't get one): find the release by its tag then. A
// draft has no tag link of its own, so it is looked up in the list.
const releaseId =
  givenId ||
  JSON.parse(gh("api", `repos/${repo}/releases?per_page=100`)).find((r) => r.tag_name === tag)?.id;
if (!releaseId) {
  console.error(`No release for ${tag}.`);
  process.exit(1);
}

const assets = JSON.parse(gh("api", `repos/${repo}/releases/${releaseId}/assets?per_page=100`));
const latest = assets.find((a) => a.name === "latest.json");
if (!latest) {
  console.error("The release has no latest.json.");
  process.exit(1);
}
const json = JSON.parse(
  gh("api", "-H", "Accept: application/octet-stream", `repos/${repo}/releases/assets/${latest.id}`),
);

const byApiUrl = new Map(assets.map((a) => [a.url, a.name]));
const download = `https://github.com/${repo}/releases/download/${tag}/`;
let changed = 0;
for (const [platform, entry] of Object.entries(json.platforms ?? {})) {
  if (entry.url.startsWith(download)) continue;
  const name = byApiUrl.get(entry.url);
  if (!name) {
    console.error(`${platform}: ${entry.url} isn't one of the release's files.`);
    process.exit(1);
  }
  entry.url = download + encodeURIComponent(name);
  changed++;
  console.log(`${platform}: ${entry.url}`);
}

if (changed === 0) {
  console.log("latest.json already uses download links.");
} else {
  const file = join(tmpdir(), "latest.json");
  writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
  gh("release", "upload", tag, file, "--clobber", "--repo", repo);
  console.log(`Updated ${changed} links in latest.json.`);
}
