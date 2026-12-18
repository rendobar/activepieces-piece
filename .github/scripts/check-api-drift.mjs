#!/usr/bin/env node
// Compares the live Rendobar API against the facts this piece copies by hand,
// and prints a markdown report on stdout.
//
// The piece cannot import the Rendobar SDK, so a few API facts are written out
// in source: the endpoints it calls, the finished-job statuses, the status
// filter, the webhook events it subscribes to, the base URL and the error
// shape. Job types and their parameter forms are fetched live at design time
// (GET /jobs/types and /jobs/types/:type/schema), so they follow the API on
// their own and are not checked here.
//
// It REPORTS only. It never edits piece source and never calls a write
// endpoint. The workflow that runs it files an issue.
//
// Usage:
//   node .github/scripts/check-api-drift.mjs           # markdown to stdout
//
// Exit code is 0 whether or not drift exists (a report is not a failure); it is
// non-zero only when the live spec could not be read. When drift exists the
// report ends with the marker line DRIFT_FOUND=true.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = process.env.RENDOBAR_API_URL ?? 'https://api.rendobar.com';
const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
const SRC = join('packages', 'rendobar', 'src', 'lib');

// The API areas the piece calls. A path that starts with one of these and is
// not in the spec is reported as a removed or renamed endpoint.
const API_AREAS = ['jobs', 'assets', 'storage', 'account', 'billing', 'webhooks'];

// ─── helpers ──────────────────────────────────────────────────────────────────

// `/jobs/{id}` and `/jobs/:id` and `/jobs/${id}` all mean the same route.
function normalizePath(path) {
	return path
		.replace(/\$\{[^}]*\}/g, '{param}')
		.replace(/\{[^}]*\}/g, '{param}')
		.replace(/(^|\/):[^/]+/g, '$1{param}')
		.replace(/\/$/, '');
}

function tsFiles(dir) {
	const files = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) files.push(...tsFiles(full));
		else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) files.push(full);
	}
	return files.sort();
}

const unparsed = [];

function readSource(relative) {
	try {
		return readFileSync(join(REPO_ROOT, SRC, relative), 'utf8');
	} catch {
		unparsed.push(
			`- \`${SRC.replace(/\\/g, '/')}/${relative}\` was not found, so the checks that read it were skipped — update the path in \`.github/scripts/check-api-drift.mjs\``,
		);
		return '';
	}
}

const quoted = (text) => [...text.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
const cap = (text) => text[0].toUpperCase() + text.slice(1);

// Findings for two lists that should hold the same values.
function listDiff(what, where, piece, live) {
	const out = [];
	for (const v of live.filter((x) => !piece.includes(x))) out.push(`- ${cap(what)} \`${v}\` exists in the API but is missing from ${where}`);
	for (const v of piece.filter((x) => !live.includes(x))) out.push(`- ${cap(where)} has ${what} \`${v}\`, which the API does not have`);
	return out;
}

// The API has no machine-readable list of finished states. Each Job variant carries a
// `terminal` boolean whose description names them ("... (complete, failed or cancelled) ..."),
// so that sentence is the contract. If it stops parsing, say so rather than pass silently.
function liveJobStatuses(spec) {
	const schemas = spec.components?.schemas ?? {};
	const all = Object.keys(schemas.Job?.discriminator?.mapping ?? {}).sort();
	const doc = schemas.JobComplete?.properties?.terminal?.description ?? '';
	const named = doc.match(/\(([^)]*)\)/)?.[1] ?? '';
	const terminal = named.split(/,|\bor\b/).map((s) => s.trim()).filter(Boolean).sort();
	return { all, terminal };
}

// ─── report ───────────────────────────────────────────────────────────────────

async function main() {
	const res = await fetch(`${API}/openapi.json`, { headers: { accept: 'application/json' } });
	if (!res.ok) throw new Error(`GET /openapi.json -> ${res.status} ${res.statusText}`);
	const spec = await res.json();

	const broken = [];
	const contract = [];

	// 1. An endpoint the piece calls is gone from the live spec.
	const livePaths = new Set(Object.keys(spec.paths ?? {}).map(normalizePath));
	const pathLiteral = new RegExp(`(['\`])(/(?:${API_AREAS.join('|')})[^'\`]*)\\1`, 'g');
	const calls = new Map(); // path -> file
	for (const file of tsFiles(join(REPO_ROOT, SRC))) {
		// Comment lines mention paths too (as examples of what not to build); skip them.
		const source = readFileSync(file, 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
		for (const m of source.matchAll(pathLiteral)) {
			const path = normalizePath(m[2].split('?')[0]);
			if (!calls.has(path)) calls.set(path, file.slice(REPO_ROOT.length + 1).replace(/\\/g, '/'));
		}
	}
	if (calls.size === 0) throw new Error('No API paths found in the piece source — is this the right repo root?');
	for (const [path, where] of [...calls].sort()) {
		if (!livePaths.has(path)) {
			broken.push(`- \`${path}\` is called by \`${where}\` but is not in the live OpenAPI spec — the piece may be calling a removed or renamed endpoint`);
		}
	}

	// 2. Job statuses: the finished list (two copies), the Job type, and the Find Jobs filter.
	const statuses = liveJobStatuses(spec);
	if (statuses.all.length === 0 || statuses.terminal.length === 0) {
		unparsed.push('- The job status list or the `terminal` description could not be read from the live spec, so the status comparisons were skipped');
	} else {
		const copies = [
			['common/job.ts', /const TERMINAL_STATUSES\s*=\s*\[([^\]]*)\]/, '`TERMINAL_STATUSES` in `common/job.ts`', statuses.terminal],
			['common/pure.ts', /const TERMINAL\s*=\s*new Set\(\[([^\]]*)\]/, '`TERMINAL` in `common/pure.ts`', statuses.terminal],
			['common/job.ts', /export type Job = \{[^]*?\n\s+status:\s*((?:'[a-z]+'\s*\|\s*)+'[a-z]+')/, 'the `Job` status type in `common/job.ts`', statuses.all],
			['actions/find-jobs.ts', /(\{\s*label:[^]*)/, 'the Find Jobs status filter', statuses.all],
		];
		for (const [file, pattern, where, live] of copies) {
			const body = readSource(file).match(pattern)?.[1];
			if (body === undefined) {
				unparsed.push(`- ${cap(where)} was not found, so its status comparison was skipped`);
				continue;
			}
			const found = file === 'actions/find-jobs.ts'
				? [...body.matchAll(/value:\s*'([^']+)'/g)].map((m) => m[1]).sort()
				: quoted(body);
			contract.push(...listDiff(live === statuses.terminal ? 'finished job status' : 'job status', where, found, live));
		}
	}

	// 3. Every webhook event the finished-job trigger subscribes to must still exist.
	const liveEvents = new Set(
		spec.paths?.['/webhooks/endpoints']?.post?.requestBody?.content?.['application/json']?.schema?.properties?.subscribedEvents?.items?.enum ?? [],
	);
	const triggerSource = readSource('triggers/finished-job.ts');
	const outcomeAt = triggerSource.indexOf('const OUTCOME_EVENTS');
	const events = outcomeAt === -1 ? [] : [...new Set(triggerSource.slice(outcomeAt).split('};')[0].match(/'[a-z]+\.[a-z_]+'/g) ?? [])].map((e) => e.slice(1, -1));
	if (triggerSource && (events.length === 0 || liveEvents.size === 0)) {
		unparsed.push('- The webhook events in `triggers/finished-job.ts` or the live event enum could not be read, so the webhook-event comparison was skipped');
	} else {
		for (const e of events.filter((x) => !liveEvents.has(x)).sort()) {
			contract.push(`- The Finished Job trigger subscribes to webhook event \`${e}\`, which the API no longer accepts`);
		}
	}

	// 4. The base URL.
	const baseUrl = readSource('common/client.ts').match(/BASE_URL\s*=\s*'([^']+)'/)?.[1];
	const liveBaseUrl = spec.servers?.[0]?.url;
	if (baseUrl && liveBaseUrl && baseUrl !== liveBaseUrl) {
		contract.push(`- \`BASE_URL\` is \`${baseUrl}\` but the spec's server is \`${liveBaseUrl}\``);
	}

	// 5. The piece reads `{ error: { message } }` off every failure.
	const errorShape = spec.components?.schemas?.ErrorResponse?.properties?.error?.properties ?? {};
	if (!errorShape.code || !errorShape.message) {
		broken.push('- `ErrorResponse` in the live spec no longer has `error.code` and `error.message`, which `common/client.ts` reads');
	}

	const actionable = [...broken, ...contract, ...unparsed];
	const driftFound = actionable.length > 0;

	// Nothing here is timestamped on purpose: the workflow compares this report
	// byte-for-byte against the open issue and stays silent when it is unchanged.
	const out = [];
	out.push('# Piece vs platform surface', '');
	out.push(
		'Weekly comparison of the live Rendobar API against the facts this piece copies by hand.',
		'Generated by `.github/scripts/check-api-drift.mjs` from `GET /openapi.json`.',
		'',
		'**Reports only.** Nothing here is applied automatically — no source is edited and no',
		'code PR is opened. Decide per item whether the piece should follow.',
		'',
	);
	if (broken.length) out.push('## Broken against the live API', '', 'The piece calls or relies on something the platform no longer offers.', '', ...broken, '');
	if (contract.length) out.push('## Contract drift', '', 'Hand-copied values that no longer match what the API describes.', '', ...contract, '');
	if (unparsed.length) out.push('## Checks that could not run', '', 'The piece moved and this report has not caught up.', '', ...unparsed, '');
	out.push('## Checked', '');
	out.push(
		`- ${calls.size} endpoint paths called by the piece, against \`paths\``,
		'- finished-job statuses, the `Job` status type and the Find Jobs filter, against the status enum and the `terminal` field',
		'- webhook events the Finished Job trigger subscribes to',
		'- `BASE_URL` and the `ErrorResponse` shape',
		'',
	);
	if (!driftFound) out.push('No drift.', '');
	out.push(`DRIFT_FOUND=${driftFound}`);
	console.log(out.join('\n'));
}

main().catch((error) => {
	console.error(`check-api-drift failed: ${error.message}`);
	process.exit(1);
});
