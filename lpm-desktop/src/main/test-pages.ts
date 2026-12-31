import { PrintFormat } from '../shared/types';

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Génère une page HTML de test calibrée pour chaque format physique.
 * Permet au technicien ou à l'opérateur de vérifier en 1 clic le routage,
 * la largeur papier et la netteté d'impression sur ce poste.
 */
export function buildTestPageHtml(
  format: PrintFormat,
  meta: { workstationName: string; printerName: string; appTitle?: string; timestamp?: string },
): string {
  const now = meta.timestamp ?? new Date().toLocaleString('fr-FR');
  const ws = escapeHtml(meta.workstationName);
  const printer = escapeHtml(meta.printerName);
  const appTitle = escapeHtml((meta.appTitle || 'LogaPrint').toUpperCase());

  if (format === 'THERMAL_80') {
    return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<style>
  @page { margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 72mm;
    font-family: 'Consolas', 'Courier New', monospace;
    font-size: 11px;
    color: #000;
    background: #fff;
  }
  .wrap { padding: 3mm 2mm; }
  .center { text-align: center; }
  .bold { font-weight: 700; }
  .sep { border-top: 1px dashed #000; margin: 6px 0; }
  .row { display: flex; justify-content: space-between; margin: 2px 0; }
  .box { border: 1px solid #000; padding: 4px; text-align: center; margin-top: 6px; font-weight: 700; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="center bold" style="font-size:14px;">${appTitle}</div>
    <div class="center">TEST IMPRIMANTE THERMIQUE 80 MM</div>
    <div class="sep"></div>
    <div class="row"><span>Poste :</span><span>${ws}</span></div>
    <div class="row"><span>Date :</span><span>${escapeHtml(now)}</span></div>
    <div class="row"><span>Format :</span><span>THERMAL_80</span></div>
    <div class="sep"></div>
    <div class="bold">Imprimante cible :</div>
    <div>${printer}</div>
    <div class="sep"></div>
    <div class="row"><span>Article test A x2</span><span>2 400 F</span></div>
    <div class="row"><span>Article test B x1</span><span>3 150 F</span></div>
    <div class="sep"></div>
    <div class="row bold"><span>TOTAL TEST</span><span>5 550 F</span></div>
    <div class="box">IMPRESSION SILENCIEUSE OK</div>
  </div>
</body>
</html>`;
  }

  if (format === 'LABEL_ROLL') {
    return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<style>
  @page { size: 50mm 30mm; margin: 0; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 50mm;
    height: 30mm;
    font-family: Arial, Helvetica, sans-serif;
    color: #000;
    background: #fff;
    overflow: hidden;
  }
  .label {
    width: 50mm;
    height: 30mm;
    padding: 2mm;
    border: 0.4mm solid #000;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .title { font-size: 8pt; font-weight: 700; }
  .sub { font-size: 6.5pt; }
  .price { font-size: 11pt; font-weight: 700; text-align: right; }
</style>
</head>
<body>
  <div class="label">
    <div>
      <div class="title">TEST ÉTIQUETTE 50×30</div>
      <div class="sub">${appTitle} — ${ws}</div>
      <div class="sub">${printer}</div>
    </div>
    <div class="price">1 250 FCFA</div>
  </div>
</body>
</html>`;
  }

  // Format A4
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="utf-8" />
<style>
  @page { size: A4; margin: 15mm; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    color: #111;
    margin: 0;
  }
  .header {
    border-bottom: 2px solid #0f766e;
    padding-bottom: 12px;
    margin-bottom: 20px;
  }
  h1 { margin: 0 0 4px; font-size: 20px; color: #0f766e; }
  .meta { font-size: 13px; color: #444; }
  table { width: 100%; border-collapse: collapse; margin-top: 16px; }
  th, td { border: 1px solid #d1d5db; padding: 8px 10px; text-align: left; font-size: 13px; }
  th { background: #f3f4f6; }
  .badge {
    display: inline-block;
    margin-top: 24px;
    padding: 8px 14px;
    border: 1.5px solid #0f766e;
    color: #0f766e;
    font-weight: 700;
    border-radius: 6px;
  }
</style>
</head>
<body>
  <div class="header">
    <h1>${appTitle} — Page de test A4</h1>
    <div class="meta">Validation du routage automatique et de l'impression silencieuse</div>
  </div>
  <table>
    <tr><th>Paramètre</th><th>Valeur</th></tr>
    <tr><td>Poste physique</td><td>${ws}</td></tr>
    <tr><td>Format cible</td><td>A4 (Factures, bordereaux, états, planches 4×10)</td></tr>
    <tr><td>Imprimante sélectionnée</td><td><strong>${printer}</strong></td></tr>
    <tr><td>Date / heure du test</td><td>${escapeHtml(now)}</td></tr>
  </table>
  <div class="badge">ROUTAGE IMPRIMANTE A4 OPÉRATIONNEL</div>
</body>
</html>`;
}
