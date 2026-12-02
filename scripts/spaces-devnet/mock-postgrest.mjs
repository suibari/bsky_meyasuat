// devnet でブラウザ確認するための、状態を持つ PostgREST のモック(メモリ上)。
// アプリ(src/lib/server/db.ts)が使う書き方だけを実装する:
//   フィルタ: eq / is.null / gt / lt / cs(配列の包含)、order=<col>.desc、limit / offset、select、
//   Prefer: count=exact(Content-Range)、resolution=merge-duplicates(users の upsert)
// 開発用の DB に devnet のテストユーザーを入れないために使う。再起動で中身は消える。
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const PORT = Number(process.env.MOCK_POSTGREST_PORT ?? 54331);
const tables = { users: [], sessions: [], messages: [], rate_limit_log: [] };
const primaryKey = { users: 'did', sessions: 'session_id', messages: 'id', rate_limit_log: 'id' };

function defaults(table, row) {
	const now = new Date().toISOString();
	switch (table) {
		case 'users':
			return { display_name: null, avatar_url: null, created_at: now, updated_at: now, ...row };
		case 'sessions':
			return { session_id: randomUUID(), created_at: now, expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(), ...row };
		case 'messages':
			return { id: randomUUID(), image_keys: [], is_read: false, created_at: now, question_record_uri: null, answer_record_uri: null, ...row };
		case 'rate_limit_log':
			return { id: randomUUID(), created_at: now, ...row };
		default:
			return row;
	}
}

function parseArrayLiteral(value) {
	// {"a","b"} → ['a','b']
	const inner = value.replace(/^\{/, '').replace(/\}$/, '');
	if (!inner) return [];
	return inner.match(/"((?:[^"\\]|\\.)*)"|[^,]+/g).map((s) => (s.startsWith('"') ? JSON.parse(s) : s));
}

function matches(row, key, cond) {
	const v = row[key];
	if (cond.startsWith('eq.')) {
		const want = cond.slice(3);
		if (typeof v === 'boolean') return String(v) === want;
		return v === want;
	}
	if (cond === 'is.null') return v === null || v === undefined;
	if (cond.startsWith('gt.')) return String(v) > cond.slice(3);
	if (cond.startsWith('lt.')) return String(v) < cond.slice(3);
	if (cond.startsWith('cs.')) return parseArrayLiteral(cond.slice(3)).every((x) => (v ?? []).includes(x));
	throw new Error(`unsupported filter ${key}=${cond}`);
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset']);

function filterRows(table, q) {
	let rows = tables[table].filter((row) => [...q.entries()].every(([k, c]) => RESERVED.has(k) || matches(row, k, c)));
	const order = q.get('order');
	if (order) {
		const [col, dir] = order.split('.');
		rows = [...rows].sort((a, b) => (dir === 'desc' ? -1 : 1) * String(a[col]).localeCompare(String(b[col])));
	}
	return rows;
}

function project(rows, q) {
	const select = q.get('select');
	if (!select || select === '*') return rows;
	const cols = select.split(',');
	return rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c]])));
}

function send(res, status, body, headers = {}) {
	res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
	res.end(body === undefined ? '' : JSON.stringify(body));
}

createServer(async (req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	const table = url.pathname.slice(1);
	const q = url.searchParams;
	if (!tables[table]) return send(res, 404, { message: `unknown table ${table}` });
	let raw = '';
	for await (const chunk of req) raw += chunk;
	const body = raw ? JSON.parse(raw) : null;
	const prefer = req.headers.prefer ?? '';
	const minimal = prefer.includes('return=minimal');

	try {
		if (req.method === 'GET') {
			const all = filterRows(table, q);
			const offset = Number(q.get('offset') ?? 0);
			const limit = q.has('limit') ? Number(q.get('limit')) : all.length;
			const page = all.slice(offset, offset + limit);
			const headers = prefer.includes('count=exact') ? { 'Content-Range': `${offset}-${offset + page.length}/${all.length}` } : {};
			return send(res, 200, project(page, q), headers);
		}
		if (req.method === 'POST') {
			const rows = (Array.isArray(body) ? body : [body]).map((r) => defaults(table, r));
			const pk = primaryKey[table];
			const out = [];
			for (const row of rows) {
				const i = tables[table].findIndex((r) => r[pk] === row[pk]);
				if (i >= 0) {
					if (!prefer.includes('merge-duplicates')) return send(res, 409, { code: '23505', message: 'duplicate key' });
					tables[table][i] = { ...tables[table][i], ...row };
					out.push(tables[table][i]);
				} else {
					tables[table].push(row);
					out.push(row);
				}
			}
			return minimal ? send(res, 201) : send(res, 201, out);
		}
		if (req.method === 'PATCH') {
			const hit = filterRows(table, q);
			for (const row of hit) Object.assign(row, body);
			return minimal ? send(res, 204) : send(res, 200, hit);
		}
		if (req.method === 'DELETE') {
			const hit = new Set(filterRows(table, q));
			tables[table] = tables[table].filter((r) => !hit.has(r));
			return minimal ? send(res, 204) : send(res, 200, [...hit]);
		}
		send(res, 405, { message: 'method not allowed' });
	} catch (e) {
		send(res, 400, { message: String(e) });
	}
}).listen(PORT, '127.0.0.1', () => {
	console.log(`devnet mock postgrest listening on http://127.0.0.1:${PORT}`);
});
