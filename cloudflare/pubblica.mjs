/*
 * Pubblica QR Targhe su Cloudflare (lo usa il workflow «Pubblica su Cloudflare» di GitHub).
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… node pubblica.mjs [--nome qr-targhe]
 * Le variabili impostate nel pannello di Cloudflare (PUBLIC_URL, LOG_RETENTION_DAYS…) e il
 * segreto ADMIN_TOKEN non vengono toccati.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const i = args.indexOf('--nome');
const name = (i >= 0 ? args[i + 1] : '') || 'qr-targhe';
if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
  console.error(`Nome del Worker non valido: «${name}». Usa solo lettere minuscole, numeri e trattini (es. qr-targhe).`);
  process.exit(1);
}
for (const v of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
  if (!process.env[v]) { console.error(`Manca ${v}: aggiungilo ai segreti del repository (Settings → Secrets and variables → Actions).`); process.exit(1); }
}
const run = (cmd, argv) => {
  const r = spawnSync(cmd, argv, { cwd: HERE, stdio: 'inherit', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  if (r.status !== 0) process.exit(r.status || 1);
};
run(process.execPath, ['prepara.mjs']);
run(process.execPath, [path.join(HERE, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), 'deploy', '--name', name, '--keep-vars']);
console.log(`Pubblicato: il Worker «${name}» è su https://${name}.<il tuo sottodominio>.workers.dev/`);
