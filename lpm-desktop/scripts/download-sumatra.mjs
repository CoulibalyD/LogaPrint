/**
 * Télécharge l'exécutable portable SumatraPDF (Windows 64 bits) dans
 * resources/bin/SumatraPDF.exe afin qu'il soit embarqué dans l'installeur Electron.
 *
 * Usage : npm run setup:sumatra
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SUMATRA_VERSION = '3.5.2';
const ZIP_URL = `https://www.sumatrapdfreader.org/dl/rel/${SUMATRA_VERSION}/SumatraPDF-${SUMATRA_VERSION}-64.zip`;
const TARGET_DIR = path.resolve(import.meta.dirname, '../resources/bin');
const TARGET_EXE = path.join(TARGET_DIR, 'SumatraPDF.exe');
const TMP_ZIP = path.join(TARGET_DIR, `SumatraPDF-${SUMATRA_VERSION}-64.zip`);

async function main() {
  fs.mkdirSync(TARGET_DIR, { recursive: true });

  if (fs.existsSync(TARGET_EXE)) {
    console.log(`[setup:sumatra] Déjà présent : ${TARGET_EXE}`);
    return;
  }

  console.log(`[setup:sumatra] Téléchargement de SumatraPDF ${SUMATRA_VERSION} depuis ${ZIP_URL}...`);
  const res = await fetch(ZIP_URL);
  if (!res.ok) {
    throw new Error(`Échec du téléchargement HTTP ${res.status} (${res.statusText})`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(TMP_ZIP, buffer);

  console.log('[setup:sumatra] Extraction...');
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -Path '${TMP_ZIP}' -DestinationPath '${TARGET_DIR}' -Force`,
      ],
      { stdio: 'inherit' },
    );
  } else {
    execFileSync('unzip', ['-o', TMP_ZIP, '-d', TARGET_DIR], { stdio: 'inherit' });
  }

  // Renomme SumatraPDF-3.5.2-64.exe -> SumatraPDF.exe
  const extracted = fs
    .readdirSync(TARGET_DIR)
    .find((f) => /^SumatraPDF.*\.exe$/i.test(f) && f !== 'SumatraPDF.exe');

  if (extracted) {
    fs.renameSync(path.join(TARGET_DIR, extracted), TARGET_EXE);
  }

  fs.unlinkSync(TMP_ZIP);

  if (!fs.existsSync(TARGET_EXE)) {
    throw new Error('SumatraPDF.exe introuvable après extraction.');
  }

  console.log(`[setup:sumatra] OK -> ${TARGET_EXE}`);
}

main().catch((err) => {
  console.error('[setup:sumatra] Erreur :', err.message);
  process.exit(1);
});
