#!/usr/bin/env node
/**
 * Script générique prêt à l'emploi pour intégrer LogaPrint dans n'importe quel
 * projet frontend existant (Next.js, Angular, React/Vite, Vue, Svelte, TypeScript pur).
 *
 * Zéro dépendance npm — fonctionne sur macOS, Linux et Windows (Node.js >= 18).
 *
 * Exemples d'utilisation :
 *   node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet
 *   node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --framework=angular
 *   node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --framework=nextjs --dry-run
 *   node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --dest=src/shared/printing --force
 *   node integrate-logaprint.mjs /chemin/vers/mon-projet --repo=https://github.com/CoulibalyD/LogaPrint.git
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_URL = 'https://github.com/CoulibalyD/LogaPrint.git';
const DEFAULT_SSH_REPO_URL = 'git@github.com:CoulibalyD/LogaPrint.git';
const VALID_FRAMEWORKS = ['auto', 'nextjs', 'angular', 'ts'];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function printHelp() {
  console.log(`
LogaPrint — Script générique d'intégration frontend

Usage :
  node integrate-logaprint.mjs <chemin-du-projet> [options]

Options :
  --framework=auto|nextjs|angular|ts   Force le type de projet (défaut : auto)
  --core-only                          Copie uniquement le cœur pur TS (+ hook React si Next.js),
                                       sans composants UI Tailwind/Material (idéal pour MUI / LPM)
  --dest=<chemin-relatif>              Dossier de destination personnalisé dans le projet cible
                                       (ex. --dest=src/features/@printing pour Loga Pharma)
  --alias=<préfixe>                    Préfixe d'import affiché dans les instructions (ex. src ou @)
  --repo=<url-git>                     URL du dépôt LogaPrint (utilisé hors clone local)
  --branch=<branche>                   Branche Git à utiliser (défaut : main)
  --dry-run                            Simule l'opération sans écrire aucun fichier
  --force                              Écrase les fichiers déjà présents dans la destination
  --no-audit                           Désactive l'audit des appels window.print() / PDF
  -h, --help                           Affiche cette aide

Exemples :
  node scripts/integrate-logaprint.mjs ../lpm-frontend --core-only --dest=src/features/@printing --alias=src
  node scripts/integrate-logaprint.mjs ../mon-app-nextjs
  node scripts/integrate-logaprint.mjs ../mon-app-angular --dest=src/app/core/printing
  node scripts/integrate-logaprint.mjs ../mon-app-vue --framework=ts --dry-run
`);
}

function parseArgs(argv) {
  const opts = {
    targetDir: '',
    framework: 'auto',
    coreOnly: false,
    dest: '',
    alias: '',
    repo: '',
    branch: 'main',
    dryRun: false,
    force: false,
    audit: true,
    help: false,
  };

  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--core-only') {
      opts.coreOnly = true;
    } else if (arg === '--no-audit') {
      opts.audit = false;
    } else if (arg.startsWith('--framework=')) {
      opts.framework = arg.slice('--framework='.length).trim().toLowerCase();
    } else if (arg.startsWith('--dest=')) {
      opts.dest = arg.slice('--dest='.length).trim();
    } else if (arg.startsWith('--alias=')) {
      opts.alias = arg.slice('--alias='.length).trim().replace(/\/+$/, '');
    } else if (arg.startsWith('--repo=')) {
      opts.repo = arg.slice('--repo='.length).trim();
    } else if (arg.startsWith('--branch=')) {
      opts.branch = arg.slice('--branch='.length).trim();
    } else if (!arg.startsWith('-') && !opts.targetDir) {
      opts.targetDir = arg;
    } else {
      throw new Error(`Argument inconnu : ${arg}`);
    }
  }

  if (!VALID_FRAMEWORKS.includes(opts.framework)) {
    throw new Error(
      `Framework invalide "${opts.framework}". Valeurs autorisées : ${VALID_FRAMEWORKS.join(', ')}`,
    );
  }

  return opts;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isLogaPrintSourceRoot(dir) {
  return (
    fs.existsSync(path.join(dir, 'nextjs-integration', 'src', 'lib', 'printing', 'printer-service.ts')) &&
    fs.existsSync(path.join(dir, 'angular-integration', 'src', 'lpm-printer.service.ts'))
  );
}

function resolveLogaPrintSource(opts) {
  // 1. Si exécuté depuis un clone local de LogaPrint et sans --repo explicite
  const candidateRoot = path.resolve(__dirname, '..');
  if (!opts.repo && isLogaPrintSourceRoot(candidateRoot)) {
    return { sourceRoot: candidateRoot, cleanup: () => {} };
  }

  // 2. Sinon clone léger (depth 1) dans un dossier temporaire
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logaprint-src-'));
  const urlsToTry = opts.repo ? [opts.repo] : [DEFAULT_REPO_URL, DEFAULT_SSH_REPO_URL];
  let lastError = null;

  for (const url of urlsToTry) {
    try {
      console.log(`→ Récupération de LogaPrint depuis ${url} (branche ${opts.branch})…`);
      execFileSync(
        'git',
        ['clone', '--depth', '1', '--branch', opts.branch, url, tmpDir],
        { stdio: 'pipe' },
      );
      if (isLogaPrintSourceRoot(tmpDir)) {
        return {
          sourceRoot: tmpDir,
          cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
        };
      }
    } catch (err) {
      lastError = err;
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.mkdirSync(tmpDir, { recursive: true });
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  throw new Error(
    `Impossible de cloner LogaPrint (${lastError instanceof Error ? lastError.message : String(lastError)}).`,
  );
}

function detectProjectInfo(targetDir, requestedFramework) {
  const pkgPath = path.join(targetDir, 'package.json');
  const pkg = readJsonSafe(pkgPath);
  const allDeps = {
    ...(pkg?.dependencies || {}),
    ...(pkg?.devDependencies || {}),
  };

  const hasAngularJson = fs.existsSync(path.join(targetDir, 'angular.json'));
  const hasSrcDir = fs.existsSync(path.join(targetDir, 'src'));

  let framework = requestedFramework;
  if (framework === 'auto') {
    if (allDeps.next || fs.existsSync(path.join(targetDir, 'next.config.js')) || fs.existsSync(path.join(targetDir, 'next.config.mjs')) || fs.existsSync(path.join(targetDir, 'next.config.ts'))) {
      framework = 'nextjs';
    } else if (allDeps['@angular/core'] || hasAngularJson) {
      framework = 'angular';
    } else {
      framework = 'ts';
    }
  }

  const devPort =
    framework === 'angular'
      ? 4200
      : framework === 'nextjs'
        ? 3000
        : allDeps.vite
          ? 5173
          : 3000;

  return {
    framework,
    hasSrcDir,
    hasAngularMaterial: Boolean(allDeps['@angular/material']),
    hasReactPdf: Boolean(allDeps['@react-pdf/renderer']),
    projectName: pkg?.name || path.basename(targetDir),
    devPort,
  };
}

function listFilesRecursive(dir, baseDir = dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full, baseDir));
    } else if (entry.isFile()) {
      results.push({
        absPath: full,
        relPath: path.relative(baseDir, full),
      });
    }
  }
  return results;
}

function buildCopyPlan(sourceRoot, targetDir, info, opts) {
  const plan = []; // { from?: string, content?: string, to: string }
  const customDest = opts.dest;
  const coreOnly = opts.coreOnly;

  if (info.framework === 'nextjs') {
    const libSrc = path.join(sourceRoot, 'nextjs-integration', 'src', 'lib', 'printing');
    const compSrc = path.join(sourceRoot, 'nextjs-integration', 'src', 'components', 'printing');

    if (coreOnly) {
      const destRoot = customDest
        ? path.resolve(targetDir, customDest)
        : path.join(targetDir, info.hasSrcDir ? 'src' : '', 'lib', 'printing');
      for (const f of listFilesRecursive(libSrc)) {
        plan.push({
          from: f.absPath,
          to: path.join(destRoot, f.relPath),
        });
      }
      return { plan, installedRoot: destRoot, skipAuditDirs: [destRoot] };
    }

    const baseRoot = customDest
      ? path.resolve(targetDir, customDest)
      : info.hasSrcDir
        ? path.join(targetDir, 'src')
        : targetDir;

    for (const f of listFilesRecursive(libSrc)) {
      plan.push({
        from: f.absPath,
        to: path.join(baseRoot, 'lib', 'printing', f.relPath),
      });
    }
    for (const f of listFilesRecursive(compSrc)) {
      plan.push({
        from: f.absPath,
        to: path.join(baseRoot, 'components', 'printing', f.relPath),
      });
    }
    return {
      plan,
      installedRoot: baseRoot,
      skipAuditDirs: [
        path.join(baseRoot, 'lib', 'printing'),
        path.join(baseRoot, 'components', 'printing'),
      ],
    };
  }

  if (info.framework === 'angular' && !coreOnly) {
    const destRoot = customDest
      ? path.resolve(targetDir, customDest)
      : path.join(targetDir, 'src', 'app', 'core', 'printing');

    const angularSrc = path.join(sourceRoot, 'angular-integration', 'src');
    for (const f of listFilesRecursive(angularSrc)) {
      plan.push({
        from: f.absPath,
        to: path.join(destRoot, f.relPath),
      });
    }
    return { plan, installedRoot: destRoot, skipAuditDirs: [destRoot] };
  }

  // Mode 'ts' : pur TypeScript (React, Vite, Vue, Svelte, Vanilla TS)
  const destRoot = customDest
    ? path.resolve(targetDir, customDest)
    : info.hasSrcDir
      ? path.join(targetDir, 'src', 'lib', 'printing')
      : path.join(targetDir, 'lib', 'printing');

  const coreSrc = path.join(sourceRoot, 'angular-integration', 'src');
  const coreFiles = [
    'types.ts',
    'browser-fallback.ts',
    'printer-service.ts',
    'dom-snapshot.ts',
    'window-print-interceptor.ts',
  ];
  for (const name of coreFiles) {
    plan.push({
      from: path.join(coreSrc, name),
      to: path.join(destRoot, name),
    });
  }
  plan.push({
    content: [
      "export * from './types';",
      "export * from './browser-fallback';",
      "export * from './printer-service';",
      "export * from './dom-snapshot';",
      "export * from './window-print-interceptor';",
      '',
    ].join('\n'),
    to: path.join(destRoot, 'index.ts'),
  });

  return { plan, installedRoot: destRoot, skipAuditDirs: [destRoot] };
}

function executeCopyPlan(plan, targetDir, { dryRun, force }) {
  const conflicts = plan.filter((item) => fs.existsSync(item.to));
  if (conflicts.length > 0 && !force) {
    console.error('\n✖ Des fichiers existent déjà dans la destination (utilisez --force pour écraser) :');
    for (const c of conflicts.slice(0, 10)) {
      console.error(`  - ${path.relative(targetDir, c.to)}`);
    }
    if (conflicts.length > 10) {
      console.error(`  … et ${conflicts.length - 10} autre(s).`);
    }
    process.exit(1);
  }

  for (const item of plan) {
    const rel = path.relative(targetDir, item.to);
    if (dryRun) {
      console.log(`  [dry-run] ${rel}`);
      continue;
    }
    fs.mkdirSync(path.dirname(item.to), { recursive: true });
    if (item.from) {
      fs.copyFileSync(item.from, item.to);
    } else if (typeof item.content === 'string') {
      fs.writeFileSync(item.to, item.content, 'utf8');
    }
    console.log(`  ✓ ${rel}`);
  }
}

function auditExistingPrintCalls(targetDir, skipAuditDirs) {
  const scanRoot = fs.existsSync(path.join(targetDir, 'src'))
    ? path.join(targetDir, 'src')
    : targetDir;

  const resolvedSkips = new Set(skipAuditDirs.map((d) => path.resolve(d)));
  const ignoreDirs = new Set([
    'node_modules',
    '.git',
    '.next',
    'dist',
    'dist-test',
    'build',
    'out',
    'coverage',
  ]);
  const allowedExts = new Set(['.ts', '.tsx', '.js', '.jsx', '.html', '.vue', '.svelte']);
  const hits = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    if (resolvedSkips.has(path.resolve(dir))) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignoreDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && allowedExts.has(path.extname(entry.name))) {
        const content = fs.readFileSync(full, 'utf8');
        const lines = content.split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (/\bwindow\.print\s*\(/.test(line)) {
            hits.push({ kind: 'window.print()', file: path.relative(targetDir, full), line: idx + 1, text: line.trim() });
          }
          if (/window\.open\s*\([^)]*pdf/i.test(line)) {
            hits.push({ kind: 'PDF window.open()', file: path.relative(targetDir, full), line: idx + 1, text: line.trim() });
          }
        });
      }
    }
  }

  walk(scanRoot);
  return hits;
}

function printNextSteps(targetDir, info, installedRoot, auditHits, opts) {
  const relRoot = path.relative(targetDir, installedRoot) || '.';
  const importPrefix = opts.alias
    ? `${opts.alias}/${relRoot.replace(/^src\//, '')}`
    : relRoot.startsWith('src/')
      ? `@/${relRoot.replace(/^src\//, '')}`
      : `./${relRoot}`;

  console.log('\n==============================================================');
  console.log(opts.dryRun ? '  SIMULATION TERMINÉE (aucun fichier écrit)' : '  INTÉGRATION LOGAPRINT TERMINÉE');
  console.log('==============================================================');
  console.log(`Projet cible : ${info.projectName}`);
  console.log(`Framework    : ${info.framework}${opts.coreOnly ? ' (core-only)' : ''}`);
  console.log(`Destination  : ${relRoot}`);

  if (auditHits.length > 0) {
    console.log(`\nPoint(s) d'impression détecté(s) à migrer (${auditHits.length}) :`);
    for (const h of auditHits.slice(0, 25)) {
      console.log(`  • [${h.kind}] ${h.file}:${h.line}`);
    }
    if (auditHits.length > 25) {
      console.log(`  … et ${auditHits.length - 25} autre(s).`);
    }
  } else {
    console.log('\nAucun appel window.print() existant détecté dans le projet.');
  }

  console.log('\nProchaines étapes :');
  if (info.framework === 'nextjs') {
    const libImport = opts.coreOnly ? importPrefix : `${opts.alias || '@'}/lib/printing`;
    if (!opts.coreOnly) {
      console.log(`  1. Ajoutez <PrinterStatusBadge /> dans votre barre de navigation ('use client') :`);
      console.log(`       import { PrinterStatusBadge } from '${opts.alias || '@'}/components/printing/PrinterStatusBadge';`);
    } else {
      console.log(`  1. Mode --core-only : branchez vos propres composants UI (ex. MUI) sur useWorkstationPrinters() :`);
      console.log(`       import { useWorkstationPrinters, printerService } from '${libImport}';`);
    }
    console.log(`  2. Option zéro-suppression (si vos écrans utilisent déjà window.print()) :`);
    console.log(`       import { installWindowPrintInterceptor } from '${libImport}';`);
    console.log(`       // Dans un Client Component racine (useEffect) :`);
    console.log(`       const handle = installWindowPrintInterceptor({ defaultFormat: 'A4' });`);
    console.log(`       return () => handle.uninstall();`);
    console.log(`  3. Appels multi-formats explicites (tickets 80 mm / multi-souches, PDF, étiquettes) :`);
    console.log(`       import { printerService } from '${libImport}';`);
    console.log(`       await printerService.printReceiptHtml(htmlOuSouches); // Thermique 80 mm`);
    console.log(`       await printerService.printA4Html(html);               // A4 HTML`);
    console.log(`       await printerService.printA4Pdf(pdfBlob);             // A4 PDF (orientation auto)`);
    console.log(`       await printerService.printLabelPdf(blob, { labelMode: 'ROLL_50x30' });`);
  } else if (info.framework === 'angular' && !opts.coreOnly) {
    console.log(`  1. Importez LpmPrintingModule dans votre ToolbarModule / SharedModule :`);
    console.log(`       import { LpmPrintingModule } from './${relRoot.replace(/^src\/app\//, '')}/lpm-printing.module';`);
    if (!info.hasAngularMaterial) {
      console.log(`     ⚠ Note : @angular/material n'est pas détecté. Utilisez le cœur pur TypeScript (printer-service.ts) ou installez @angular/material.`);
    }
    console.log(`  2. Ajoutez <lpm-printer-status-badge></lpm-printer-status-badge> dans votre toolbar.`);
    console.log(`  3. Option zéro-suppression (dans AppComponent) pour intercepter tous les window.print() :`);
    console.log(`       this.lpmPrinter.installWindowPrintInterceptor({ defaultFormat: 'A4' });`);
    console.log(`  4. Ou appels explicites via LpmPrinterService :`);
    console.log(`       await this.lpmPrinter.printCurrentPage('A4');`);
    console.log(`       await this.lpmPrinter.printReceiptHtml(ticketHtml);`);
    console.log(`       await this.lpmPrinter.printPdfFromUrl(pdfUrl, 'A4');`);
  } else {
    console.log(`  1. Option zéro-suppression (au démarrage de l'app) :`);
    console.log(`       import { installWindowPrintInterceptor } from './${relRoot}';`);
    console.log(`       installWindowPrintInterceptor({ defaultFormat: 'A4' });`);
    console.log(`  2. Ou appels explicites multi-formats :`);
    console.log(`       import { printerService, captureCurrentDocumentHtml } from './${relRoot}';`);
    console.log(`       await printerService.printA4Html(captureCurrentDocumentHtml());`);
    console.log(`       await printerService.printReceiptHtml(ticketHtml);`);
    console.log(`       await printerService.printA4Pdf(pdfBlob);`);
  }

  console.log(`\nPour tester en local avec LogaPrint (mode agent Chrome/Edge sur http://127.0.0.1:17022) :`);
  console.log(`  cd <dossier-LogaPrint>/lpm-desktop && npm run dev`);
  console.log(`  Puis ouvrez simplement votre app dans Chrome / Edge (ex. http://localhost:${info.devPort} ou :3022).\n`);
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`✖ ${err instanceof Error ? err.message : String(err)}`);
    printHelp();
    process.exit(1);
  }

  if (opts.help || !opts.targetDir) {
    printHelp();
    process.exit(opts.help ? 0 : 1);
  }

  const targetDir = path.resolve(process.cwd(), opts.targetDir);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    console.error(`✖ Dossier projet cible introuvable : ${targetDir}`);
    process.exit(1);
  }

  const { sourceRoot, cleanup } = resolveLogaPrintSource(opts);
  try {
    const info = detectProjectInfo(targetDir, opts.framework);
    console.log(`LogaPrint — Intégration dans "${info.projectName}" (détecté : ${info.framework})`);

    const { plan, installedRoot, skipAuditDirs } = buildCopyPlan(sourceRoot, targetDir, info, opts);
    console.log(`\nCopie de ${plan.length} fichier(s) :`);
    executeCopyPlan(plan, targetDir, { dryRun: opts.dryRun, force: opts.force });

    const auditHits = opts.audit ? auditExistingPrintCalls(targetDir, skipAuditDirs) : [];
    printNextSteps(targetDir, info, installedRoot, auditHits, opts);
  } finally {
    cleanup();
  }
}

main();
