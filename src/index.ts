/**
 * Discord Phoenix version tracker.
 *
 * A scheduled trigger checks Discord's update manifest for new Phoenix
 * builds. When a newer build appears, the worker sends HEAD requests to
 * the distribution URLs of any builds in between to learn their upload
 * timestamps and sizes. Only metadata is stored (in KV) — no binaries
 * are ever downloaded.
 */

interface Env {
    VERSIONS: KVNamespace;
}

interface VersionRecord {
    /** Full version string, e.g. "2.0.101497". */
    version: string;
    /** Numeric build component, e.g. 101497. */
    build: number;
    /** ISO timestamp from the distribution's Last-Modified header. */
    releasedAt: string;
    /** Distribution size in bytes, when known. */
    size: number | null;
    /** SHA-256 of the distribution, when known (latest build only). */
    sha256: string | null;
    /** ISO timestamp of when this tracker first saw the build. */
    firstSeenAt: string;
}

interface TrackerState {
    versions: VersionRecord[];
    /** Highest build number reported by the manifest at the last check. */
    latestBuild: number;
    /** Next build number to probe with a HEAD request. */
    probeCursor: number;
    /** ISO timestamp of the last successful manifest check. */
    lastCheckAt: string | null;
}

const STATE_KEY = "versions:v1";
const MANIFEST_URL = new URL("https://updates.discord.com/distributions/phoenix/manifests/latest");
const DISTRO_BASE = "https://development.dl2.discordapp.net/distro/phoenix/development/win/x64";
/** Keep each cron run well inside the Workers subrequest budget. */
const MAX_PROBES_PER_RUN = 40;

function emptyState(): TrackerState {
    return { versions: [], latestBuild: 0, probeCursor: 0, lastCheckAt: null };
}

async function loadState(env: Env): Promise<TrackerState> {
    const raw = await env.VERSIONS.get(STATE_KEY);
    if (!raw) return emptyState();
    try {
        const parsed = JSON.parse(raw) as TrackerState;
        if (!Array.isArray(parsed.versions)) return emptyState();
        return parsed;
    } catch {
        return emptyState();
    }
}

async function saveState(env: Env, state: TrackerState): Promise<void> {
    state.versions.sort((a, b) => a.build - b.build);
    await env.VERSIONS.put(STATE_KEY, JSON.stringify(state));
}

interface LatestBuild {
    version: string;
    build: number;
    size: number;
    sha256: string;
}

async function fetchLatestBuild(signal?: AbortSignal): Promise<LatestBuild> {
    MANIFEST_URL.search = new URLSearchParams({
        platform: "win",
        arch: "x64",
        channel: "development",
    }).toString();
    const response = await fetch(MANIFEST_URL, { signal });
    if (!response.ok) {
        throw new Error(`Discord manifest returned HTTP ${response.status}.`);
    }
    const { full } = (await response.json()) as {
        full: { host_version: number[]; package_sha256: string; package_size: number };
    };
    if (!Array.isArray(full?.host_version) || !full.host_version.length) {
        throw new Error("Manifest is missing the full package version.");
    }
    return {
        version: full.host_version.join("."),
        build: full.host_version[full.host_version.length - 1],
        size: full.package_size,
        sha256: full.package_sha256,
    };
}

/** Returns a record for the build if the distribution exists, else null. */
async function probeBuild(build: number, now: Date): Promise<VersionRecord | null> {
    const response = await fetch(`${DISTRO_BASE}/2.0.${build}/full.distro`, { method: "HEAD" });
    if (!response.ok) return null;
    const lastModified = response.headers.get("last-modified");
    const releasedAt = lastModified && !Number.isNaN(Date.parse(lastModified))
        ? new Date(lastModified).toISOString()
        : now.toISOString();
    const length = Number(response.headers.get("content-length"));
    return {
        version: `2.0.${build}`,
        build,
        releasedAt,
        size: Number.isFinite(length) && length > 0 ? length : null,
        sha256: null,
        firstSeenAt: now.toISOString(),
    };
}

/**
 * One collection pass: read the manifest, then probe any builds between
 * the stored cursor and the latest build (at most MAX_PROBES_PER_RUN).
 */
export async function collect(env: Env): Promise<TrackerState> {
    const now = new Date();
    const state = await loadState(env);
    const latest = await fetchLatestBuild();
    state.lastCheckAt = now.toISOString();

    let changed = false;
    if (state.versions.length === 0 && state.latestBuild === 0) {
        // First run (no seed data): only record the current build. The
        // historical backfill is a separate one-time script (see README).
        const record = await probeBuild(latest.build, now);
        if (record) {
            record.sha256 = latest.sha256;
            record.size = latest.size;
            state.versions.push(record);
        } else {
            state.versions.push({
                version: latest.version,
                build: latest.build,
                releasedAt: now.toISOString(),
                size: latest.size,
                sha256: latest.sha256,
                firstSeenAt: now.toISOString(),
            });
        }
        state.latestBuild = latest.build;
        state.probeCursor = latest.build + 1;
        changed = true;
    } else {
        if (state.probeCursor < latest.build + 1) {
            const known = new Set(state.versions.map(v => v.build));
            const endExclusive = Math.min(latest.build + 1, state.probeCursor + MAX_PROBES_PER_RUN);
            for (let build = state.probeCursor; build < endExclusive; build++) {
                if (!known.has(build)) {
                    const record = await probeBuild(build, now);
                    if (record) state.versions.push(record);
                }
            }
            state.probeCursor = endExclusive;
            changed = true;
        }
        if (state.latestBuild !== latest.build) {
            state.latestBuild = latest.build;
            changed = true;
        }
        const current = state.versions.find(v => v.build === latest.build);
        if (current && (current.sha256 !== latest.sha256 || current.size !== latest.size)) {
            current.sha256 = latest.sha256;
            current.size = latest.size;
            changed = true;
        }
    }

    // Persist on every run so lastCheckAt always reflects the latest
    // successful check, even when no new build appeared.
    await saveState(env, state);
    return state;
}

/* ------------------------------------------------------------------ */
/* Page rendering                                                      */
/* ------------------------------------------------------------------ */

function escapeHtml(value: string): string {
    return value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function formatDate(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return new Intl.DateTimeFormat("en-US", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "UTC",
    }).format(date) + " UTC";
}

function formatSize(bytes: number | null): string {
    if (bytes === null) return "—";
    return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function renderPage(state: TrackerState): string {
    const versions = [...state.versions].sort((a, b) => b.build - a.build);
    const rows = versions
        .map((v, i) => {
            const badge = i === 0 ? ' <span class="badge">latest</span>' : "";
            return `<tr>
                <td class="version">${escapeHtml(v.version)}${badge}</td>
                <td><time class="ts" datetime="${v.releasedAt}">${formatDate(v.releasedAt)}</time></td>
                <td>${formatSize(v.size)}</td>
                <td class="dim"><time class="ts" datetime="${v.firstSeenAt}">${formatDate(v.firstSeenAt)}</time></td>
            </tr>`;
        })
        .join("\n");
    const updated = state.lastCheckAt
        ? `<time class="ts" datetime="${state.lastCheckAt}">${formatDate(state.lastCheckAt)}</time>`
        : "never";
    const empty = versions.length === 0
        ? `<p class="empty">No builds recorded yet. The tracker runs every 30 minutes; check back soon.</p>`
        : `<table>
                <thead><tr><th>Version</th><th>Released</th><th>Size</th><th>First seen</th></tr></thead>
                <tbody>${rows}</tbody>
            </table>`;

    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <meta name="color-scheme" content="light dark" />
    <title>Discord Phoenix Version History</title>
    <style>
        :root {
            color-scheme: light dark;
            --surface: light-dark(white, #24242d);
            --border: light-dark(#dddde6, #484853);
            --muted: light-dark(#545460, #c5c5d0);
            --accent: light-dark(#494fa5, #b5baff);
            --page: light-dark(#f4f4f8, #18181e);
        }
        body {
            font-family: Roboto, system-ui, sans-serif;
            margin: 0;
            padding: clamp(1.25rem, 6vw, 4rem) 1rem;
            background: var(--page);
            color: light-dark(#232331, #f2f2f6);
        }
        main { max-width: 52rem; margin-inline: auto; }
        h1 { font-size: clamp(1.5rem, 4vw, 2rem); margin: 0 0 0.5rem; }
        .intro { color: var(--muted); line-height: 1.5; margin: 0 0 1.25rem; }
        .toolbar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center; margin-bottom: 1rem; }
        input[type="search"] {
            font: inherit; flex: 1 1 14rem; min-height: 2.5rem; padding: 0 0.75rem;
            border-radius: 0.5rem; border: 1px solid var(--border);
            background: var(--surface); color: inherit;
        }
        .updated { color: var(--muted); font-size: 0.875rem; }
        .card {
            background: var(--surface); border: 1px solid var(--border);
            border-radius: 0.875rem; padding: clamp(1rem, 4vw, 1.75rem);
            overflow-x: auto;
        }
        table { border-collapse: collapse; width: 100%; font-size: 0.95rem; }
        th, td { text-align: left; padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
        th { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
        tbody tr:last-child td { border-bottom: 0; }
        .version { font-family: ui-monospace, "JetBrains Mono", monospace; font-weight: 650; }
        .dim { color: var(--muted); }
        .badge {
            font-family: Roboto, system-ui, sans-serif; font-size: 0.68rem; font-weight: 700;
            text-transform: uppercase; letter-spacing: 0.05em;
            background: var(--accent); color: light-dark(white, #202348);
            border-radius: 999px; padding: 0.12rem 0.5rem; margin-left: 0.4rem; vertical-align: middle;
        }
        .empty { color: var(--muted); margin: 0; }
        footer { color: var(--muted); font-size: 0.8rem; margin-top: 1rem; line-height: 1.5; }
        a { color: var(--accent); }
    </style>
</head>
<body>
    <main>
        <h1>Discord Phoenix Version History</h1>
        <p class="intro">Every Phoenix build published to Discord's development channel (Windows x64), newest first. Release times are the upload timestamps reported by Discord's servers, converted to your device's timezone.</p>
        <div class="toolbar">
            <input type="search" id="filter" placeholder="Filter by version, e.g. 101497" aria-label="Filter by version" />
            <span class="updated">Last checked: ${updated} <span id="tz-note"></span></span>
        </div>
        <div class="card">
            ${empty}
        </div>
        <footer>
            Metadata only — no binaries are stored. Data refreshes every 30 minutes.
            Raw data: <a href="/api/versions">/api/versions</a>
        </footer>
    </main>
    <script>
        // Re-render server timestamps (UTC) in the visitor's local timezone.
        const fmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
        for (const el of document.querySelectorAll("time.ts")) {
            const date = new Date(el.dateTime);
            if (!Number.isNaN(date.getTime())) el.textContent = fmt.format(date);
        }
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (tz) document.getElementById("tz-note").textContent = "(" + tz + ")";

        const input = document.getElementById("filter");
        const rows = [...document.querySelectorAll("tbody tr")];
        input.addEventListener("input", () => {
            const q = input.value.trim().toLowerCase();
            for (const row of rows) {
                row.style.display = row.textContent.toLowerCase().includes(q) ? "" : "none";
            }
        });
    </script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* Worker entrypoint                                                   */
/* ------------------------------------------------------------------ */

export default {
    async fetch(request: Request, env: Env): Promise<Response> {
        const url = new URL(request.url);
        if (url.pathname === "/api/versions") {
            const state = await loadState(env);
            return Response.json(
                {
                    updatedAt: state.lastCheckAt,
                    latestBuild: state.latestBuild || null,
                    versions: [...state.versions].sort((a, b) => b.build - a.build),
                },
                { headers: { "Cache-Control": "public, max-age=60" } },
            );
        }
        if (url.pathname === "/" || url.pathname === "/history") {
            const state = await loadState(env);
            return new Response(renderPage(state), {
                headers: {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "public, max-age=60",
                },
            });
        }
        return new Response("Not found.\n", { status: 404 });
    },

    async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
        ctx.waitUntil(
            collect(env).catch(error => {
                console.error("Version collection failed:", error);
            }),
        );
    },
};
