/**
 * Télécharge l'exécutable portable SumatraPDF (Windows 64 bits) dans
 * resources/bin/SumatraPDF.exe afin qu'il soit embarqué dans l'installeur Electron.
 * Vérifie strictement le condensat SHA-256 du ZIP téléchargé avant extraction.
 *
 * Usage : npm run setup:sumatra
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SUMATRA_VERSION = '3.5.2';
const EXPECTED_ZIP_SHA256 = '66ccb395c9184dce6822dfbb9970c877383b3ead6d9417b5106a844aac512989';
const ZIP_URL = `https://www.sumatrapdfreader.org/dl/rel/${SUMATRA_VERSION}/SumatraPDF-${SUMATRA_VERSION}-64.zip`;
const TARGET_DIR = path.resolve(import.meta.dirname, '../resources/bin');
const TARGET_EXE = path.join(TARGET_DIR, 'SumatraPDF.exe');
const TMP_ZIP = path.join(TARGET_DIR, `SumatraPDF-${SUMATRA_VERSION}-64.zip`);

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function hasPeHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(2);
    fs.readSync(fd, header, 0, 2, 0);
    return header[0] === 0x4d && header[1] === 0x5a; // "MZ"
  } finally {
    fs.closeSync(fd);
  }
}

async function main() {
  fs.mkdirSync(TARGET_DIR, { recursive: true });

  if (fs.existsSync(TARGET_EXE)) {
    if (hasPeHeader(TARGET_EXE)) {
      console.log(`[setup:sumatra] Déjà présent et valide : ${TARGET_EXE}`);
      return;
    }
    console.warn('[setup:sumatra] Fichier existant invalide, re-téléchargement…');
    fs.unlinkSync(TARGET_EXE);
  }

  console.log(`[setup:sumatra] Téléchargement de SumatraPDF ${SUMATRA_VERSION} depuis ${ZIP_URL}...`);
  const res = await fetch(ZIP_URL);
  if (!res.ok) {
    throw new Error(`Échec du téléchargement HTTP ${res.status} (${res.statusText})`);
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  const actualSha256 = sha256Hex(buffer);
  if (actualSha256 !== EXPECTED_ZIP_SHA256) {
    throw new Error(
      `Échec de vérification SHA-256 pour SumatraPDF ${SUMATRA_VERSION} !\n` +
        `  Attendu : ${EXPECTED_ZIP_SHA256}\n` +
        `  Reçu    : ${actualSha256}`,
    );
  }
  console.log(`[setup:sumatra] Intégrité SHA-256 vérifiée (${actualSha256.slice(0, 16)}…).`);

  fs.writeFileSync(TMP_ZIP, buffer);

  try {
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
  } finally {
    if (fs.existsSync(TMP_ZIP)) {
      fs.unlinkSync(TMP_ZIP);
    }
  }

  if (!fs.existsSync(TARGET_EXE) || !hasPeHeader(TARGET_EXE)) {
    throw new Error('SumatraPDF.exe introuvable ou invalide après extraction.');
  }

  console.log(`[setup:sumatra] OK -> ${TARGET_EXE}`);
}

main().catch((err) => {
  console.error('[setup:sumatra] Erreur :', err.message);
  process.exit(1);
});
