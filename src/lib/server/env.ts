// ═══════════════════════════════════════════════════════════
// SERVER ENV — the single lookup path for server-side env vars.
//
// Read every env var through envVar(). Never reach for
// process.env.X directly: SvelteKit's $env/dynamic/private sees
// the real process environment at runtime (so Railway vars work),
// but NEITHER it nor process.env is ever populated from a local
// .env file — `npm run start` is a bare `node build/index.js`,
// there is no dotenv dependency, and Vite only feeds .env into
// the $env modules during `vite dev`. HMR can drop vars too.
//
// So every lookup falls back to parsing .env off disk, parsed
// once and cached. Values are taken literally: a trailing
// `# comment` or surrounding quotes become part of the value.
// ═══════════════════════════════════════════════════════════

import { env } from '$env/dynamic/private';
import { readFileSync } from 'fs';
import { join } from 'path';

let _dotenvCache: Record<string, string> | null = null;
function readDotenv(): Record<string, string> {
	if (_dotenvCache) return _dotenvCache;
	const out: Record<string, string> = {};
	try {
		const file = readFileSync(join(process.cwd(), '.env'), 'utf8');
		for (const line of file.split('\n')) {
			const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
			if (m) out[m[1]] = m[2].trim();
		}
	} catch {}
	_dotenvCache = out;
	return out;
}

export function envVar(name: string): string {
	return (env as any)[name] || process.env[name] || readDotenv()[name] || '';
}

// ── Romance engine: OFF unless explicitly switched on ──────
// The romance path runs on a self-hosted Ollama model that is no longer
// deployed, so the default is off: opt in with ROMANCE_ENGINE=on and an
// OLLAMA_URL that answers. While off, the server never probes for Ollama,
// never offers the start_romance tool, and never advertises the feature.
export function romanceEngineEnabled(): boolean {
	return envVar('ROMANCE_ENGINE').trim().toLowerCase() === 'on';
}
