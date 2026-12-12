/**
 * One-time historical backfill.
 *
 * Probes every build number in a range with HEAD requests against
 * Discord's distribution server and records the ones that exist.
 * No binaries are downloaded.
 *
 * Usage:
 *   node scripts/backfill.mjs [--from=100000] [--to=latest] [--out=seed/versions.json] [--concurrency=8]
 */

const DISTRO_BASE = "https://development.dl2.discordapp.net/distro/phoenix/development/win/x64";
const MANIFEST_URL = "https://updates.discord.com/distributions/phoenix/manifests/latest?platform=win&arch=x64&channel=development";

const args = Object.fromEntries(
    process.argv.slice(2).map(arg => {
        const [key, value] = arg.replace(/^--/, "").split("=");
        return [key, value ?? "true"];
    }),
);
const from = Number(args.from ?? 100000);
const concurrency = Math.max(1, Number(args.concurrency ?? 8));
const outPath = args.out ?? "seed/versions.json";

async function latestBuild() {
    const response = await fetch(MANIFEST_URL);
    if (!response.ok) throw new Error(`Manifest returned HTTP ${response.status}.`);
    const { full } = await response.json();
    const parts = full.host_version;
    return parts[parts.length - 1];
}

async function probe(build) {
    const response = await fetch(`${DISTRO_BASE}/2.0.${build}/full.distro`, { method: "HEAD" });
    if (!response.ok) return null;
    const lastModified = response.headers.get("last-modified");
    const releasedAt = lastModified && !Number.isNaN(Date.parse(lastModified))
        ? new Date(lastModified).toISOString()
        : new Date().toISOString();
    const length = Number(response.headers.get("content-length"));
    return {
        version: `2.0.${build}`,
        build,
        releasedAt,
        size: Number.isFinite(length) && length > 0 ? length : null,
        sha256: null,
        firstSeenAt: releasedAt,
    };
}

const to = args.to && args.to !== "latest" ? Number(args.to) : await latestBuild();
console.log(`Probing builds ${from}..${to} (${to - from + 1} numbers, concurrency ${concurrency})...`);

const found = [];
for (let start = from; start <= to; start += concurrency) {
    const batch = [];
    for (let build = start; build <= Math.min(to, start + concurrency - 1); build++) {
        batch.push(probe(build));
    }
    for (const record of await Promise.all(batch)) {
        if (record) found.push(record);
    }
    if (start % 500 < concurrency) {
        console.log(`  ...${start} checked, ${found.length} published so far`);
    }
}

found.sort((a, b) => a.build - b.build);
const latest = found[found.length - 1];
if (latest) {
    const manifest = await (await fetch(MANIFEST_URL)).json();
    if (manifest.full.host_version.join(".") === latest.version) {
        latest.sha256 = manifest.full.package_sha256;
        latest.size = manifest.full.package_size;
    }
}

const state = {
    versions: found,
    latestBuild: to,
    probeCursor: to + 1,
    lastCheckAt: new Date().toISOString(),
};

const { mkdir, writeFile } = await import("node:fs/promises");
const { dirname } = await import("node:path");
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(state, null, 2) + "\n");
console.log(`Done: ${found.length} published builds written to ${outPath}`);
