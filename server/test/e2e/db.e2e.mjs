// Real DB smoke test: uploads → chunking → embeddings → pgvector → retrieval → per-user isolation.
// Needs a pgvector-enabled Postgres: DATABASE_URL=postgresql://user:pass@host:5432/db?sslmode=disable PGSSLMODE=disable npm run e2e:db
// (e.g. `docker run -p 5432:5432 -e POSTGRES_PASSWORD=pw pgvector/pgvector:pg16`). Uses a fake LLM + fake embeddings + fake auth.
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(SERVER_DIR, 'package.json'));
const pg = require('pg');
if (!process.env.DATABASE_URL) { console.error('Set DATABASE_URL to a pgvector-enabled Postgres'); process.exit(2); }

// fake embeddings: bag-of-words hashed into 768 dims (similar text → similar vectors); FAILEMBED triggers a 500
const embed = (text) => { const v = new Array(768).fill(0); for (const w of text.toLowerCase().match(/[a-z]{3,}/g) || []) { let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) % 768; v[h] += 1; } const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1; return v.map((x) => x / n); };
const llm = http.createServer((req, res) => {
  let body = ''; req.on('data', (d) => (body += d));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    const j = JSON.parse(body || '{}');
    if (req.url.endsWith('/embeddings')) {
      if (String(j.input).includes('FAILEMBED')) { res.statusCode = 500; return res.end('{"error":"boom"}'); }
      return res.end(JSON.stringify({ data: [{ embedding: embed(String(j.input)) }] }));
    }
    const prompt = j.messages?.[0]?.content || '';
    const n = Number((prompt.match(/exactly (\d+)\./) || [])[1] || 3);
    const bank = [['Which organelle produces most cellular ATP?', 'Mitochondria', 'Ribosome', 'Golgi body', 'Lysosome'], ['Which structure drives ATP synthase activity?', 'Electron transport chain', 'Cell wall', 'Nuclear pore', 'Centriole'], ['Where do ribosomes carry out their main job?', 'Protein synthesis', 'Lipid storage', 'DNA replication', 'Photosynthesis'], ['Which organelle packages proteins for secretion?', 'Golgi body', 'Vacuole', 'Chloroplast', 'Nucleolus'], ['Oxidative phosphorylation occurs across which membrane?', 'Inner mitochondrial membrane', 'Plasma membrane', 'Outer nuclear envelope', 'Thylakoid lumen']];
    const questions = Array.from({ length: n }, (_, i) => { const b = bank[i % bank.length]; return { question: b[0] + (i >= bank.length ? ` (variant ${i} of the idea)` : ''), options: [b[1], b[2], b[3], b[4]], correctAnswer: 0, explanation: `${b[1]} is correct because the notes say mitochondria produce ATP.`, sourceReference: 'Mitochondria produce ATP' }; });
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ detectedTopic: 'Cell biology', questions }) } }] }));
  });
}).listen(5421);
const auth = http.createServer((req, res) => { const t = (req.headers.authorization || '').replace('Bearer ', ''); res.setHeader('content-type', 'application/json'); if (!t.startsWith('user-')) { res.statusCode = 401; return res.end('{}'); } res.end(JSON.stringify({ id: t, aud: 'authenticated', role: 'authenticated', email: `${t}@x.com`, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() })); }).listen(5422);

const srv = spawn('node', ['index.js'], { cwd: SERVER_DIR, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '5420', NODE_ENV: 'development', SUPABASE_URL: 'http://127.0.0.1:5422', SUPABASE_ANON_KEY: 'a', OPENAI_API_KEY: 'sk-test', OPENAI_BASE_URL: 'http://127.0.0.1:5421', EMBEDDING_PROVIDER: 'openai', DATABASE_URL: process.env.DATABASE_URL, PGSSLMODE: process.env.PGSSLMODE || 'require' } });
for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:5420/api/status', { signal: AbortSignal.timeout(500) }); break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
await new Promise((r) => setTimeout(r, 2500)); // schema init on boot

const base = 'http://127.0.0.1:5420';
const gen = (token, body) => fetch(`${base}/api/generate-quiz`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const ingest = (token, blob, name, extra = {}) => { const fd = new FormData(); fd.append('file', blob, name); for (const [k, v] of Object.entries(extra)) fd.append(k, v); return fetch(`${base}/api/ingest`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: fd, signal: AbortSignal.timeout(60000) }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) })); };
let fails = 0; const check = (n, ok, x = '') => { if (!ok) fails++; console.log(ok ? 'PASS' : 'FAIL', n, ok ? '' : x); };

function tinyPdf(text) { const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', null, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']; const st = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`; objs[3] = `<< /Length ${st.length} >>\nstream\n${st}\nendstream`; let out = '%PDF-1.4\n'; const off = []; objs.forEach((o, i) => { off.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; }); const x = out.length; out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join(''); out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`; return out; }

const notes = ('Mitochondria are organelles found in eukaryotic cells. They produce ATP through oxidative phosphorylation. The inner membrane contains the electron transport chain which drives ATP synthase. ' + 'Ribosomes synthesize proteins while the Golgi body packages them for secretion. ').repeat(8);
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false } });
await db.connect();
const count = async (sql, p = []) => Number((await db.query(sql, p)).rows[0].c);

let a = await ingest('user-a', new Blob([notes], { type: 'text/plain' }), 'cells.txt');
check('text file ingest (user A) -> 200 with chunks', a.status === 200 && a.json?.chunksCount > 0, JSON.stringify(a));
const matA = a.json?.materialId;
check('chunks stored in pgvector', (await count('SELECT count(*) c FROM document_chunks WHERE material_id=$1', [matA])) === a.json?.chunksCount);
check('material owned by user A', (await db.query('SELECT user_id FROM study_materials WHERE id=$1', [matA])).rows[0]?.user_id === 'user-a');

const pdf = await ingest('user-a', new Blob([tinyPdf('Mitochondria produce ATP through oxidative phosphorylation in eukaryotic cells and the electron transport chain')], { type: 'application/pdf' }), 'cells.pdf');
check('PDF ingest -> 200', pdf.status === 200, JSON.stringify(pdf));

let g = await gen('user-a', { materialId: matA, count: 5 });
check('generate from own material (sequential chunks) -> 200 grounded', g.status === 200 && g.json?.questions?.length === 5 && g.json?.metadata?.grounded === true, JSON.stringify(g).slice(0, 250));
g = await gen('user-a', { materialId: matA, topic: 'ATP production', count: 4 });
check('generate with topic (vector similarity search) -> 200', g.status === 200 && g.json?.questions?.length >= 1, JSON.stringify(g).slice(0, 250));
g = await gen('user-a', { count: 3 });
check("no materialId -> uses user A's own latest material", g.status === 200, JSON.stringify(g).slice(0, 200));

g = await gen('user-b', { materialId: matA, count: 3 });
check("user B using user A's materialId -> 403", g.status === 403, JSON.stringify(g).slice(0, 200));
g = await gen('user-b', { count: 3 });
check("user B with no material never gets A's data -> 400", g.status === 400, JSON.stringify(g).slice(0, 200));

const before = await count('SELECT count(*) c FROM study_materials');
const bad = await ingest('user-a', new Blob([notes + ' FAILEMBED'], { type: 'text/plain' }), 'fail.txt');
check('embedding provider failure -> error response', bad.status >= 500 || bad.status === 429, JSON.stringify(bad));
check('failed ingest leaves NO orphan material', (await count('SELECT count(*) c FROM study_materials')) === before);

const emb = await db.query('SELECT vector_dims(embedding) d FROM document_chunks LIMIT 1');
check('embeddings are 768-dim', Number(emb.rows[0]?.d) === 768);

await db.end(); srv.kill(); llm.close(); auth.close();
console.log(fails ? `${fails} FAILED` : 'ALL PASS'); process.exit(fails ? 1 : 0);
