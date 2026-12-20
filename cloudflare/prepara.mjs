/*
 * Prepara la pubblicazione su Cloudflare: copia in public/ solo i file dell'app (gli stessi
 * che il Dockerfile del NAS mette nell'immagine, mai dati o configurazione), aggiunge le
 * intestazioni di sicurezza (_headers) e scrive la versione per il Worker.
 *   node prepara.mjs
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CSP, BASE_HEADERS } from '../server/nucleo.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const OUT = path.join(HERE, 'public');
const FILES = ['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'CHANGELOG.md', 'LICENSE'];
const DIRS = ['icons', 'lib', 'fonts'];

const html = await fsp.readFile(path.join(ROOT, 'index.html'), 'utf8');
const version = html.match(/app\.js\?v=([\w.-]+)/)?.[1];
if (!version) throw new Error('Versione non trovata in index.html (app.js?v=…).');

await fsp.rm(OUT, { recursive: true, force: true });
await fsp.mkdir(OUT, { recursive: true });
for (const f of FILES) await fsp.copyFile(path.join(ROOT, f), path.join(OUT, f));
for (const d of DIRS) await fsp.cp(path.join(ROOT, d), path.join(OUT, d), { recursive: true });

const lines = (headers) => Object.entries(headers).map(([k, v]) => `  ${k}: ${v}`).join('\n');
await fsp.writeFile(path.join(OUT, '_headers'), [
  '/*', lines(BASE_HEADERS),
  '/index.html', lines({ 'Content-Security-Policy': CSP, 'Cache-Control': 'no-cache' }),
  '/sw.js', lines({ 'Cache-Control': 'no-cache' }),
  '/CHANGELOG.md', lines({ 'Content-Type': 'text/plain; charset=utf-8' }),
  '/LICENSE', lines({ 'Content-Type': 'text/plain; charset=utf-8' }),
  '',
].join('\n'));

await fsp.mkdir(path.join(HERE, 'generato'), { recursive: true });
await fsp.writeFile(path.join(HERE, 'generato', 'versione.mjs'), `// scritto da prepara.mjs: versione dell'app (app.js?v= in index.html)\nexport default ${JSON.stringify(version)};\n`);
console.log(`QR Targhe ${version}: file dell'app pronti in cloudflare/public/`);
