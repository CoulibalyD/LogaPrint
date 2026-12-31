# LogaPrint v2.0 — Impression silencieuse multi-formats (Chrome / Edge & Desktop)

**LogaPrint** supprime la fenêtre `window.print()` et route automatiquement chaque impression vers la bonne imprimante USB locale sur les postes Windows — **sans quitter Chrome / Edge** (onglets, Keycloak, favoris) grâce à son **service local d'arrière-plan (`http://127.0.0.1:17022`)** dans la barre des tâches, et sans aucune modification backend Spring Boot.

## Modes de fonctionnement (double transport automatique)

1. **Mode Agent d'arrière-plan — Chrome / Edge (recommandé)** :
   - LogaPrint tourne discrètement dans la barre des tâches Windows (démarrage automatique à l'ouverture de session, la fermeture de la fenêtre de configuration ne coupe pas le service).
   - Expose un serveur HTTP local **strictement sur `127.0.0.1:17022`** avec **CORS + Private Network Access (`Access-Control-Allow-Private-Network: true`)** et filtrage strict d'`Origin` (réseau privé LAN RFC1918 + origines autorisées ; tout site Internet public est bloqué en `403`).
   - Les utilisateurs travaillent dans **Chrome / Edge** (`http://<IP>:3022`, `http://<IP>:4200`, etc.) : 1 clic sur « Imprimer » → impression silencieuse immédiate.
2. **Mode fenêtre dédiée (optionnel)** :
   - Si une `serverUrl` est configurée, LogaPrint peut aussi ouvrir l'app directement dans sa fenêtre avec le bridge `window.logaPrint` (et alias rétrocompatible `window.lpmPrinter`).
3. **Repli navigateur automatique** :
   - Sur un poste sans LogaPrint (tablette, PC distant), repli transparent sur `window.print()` (iframe caché).

## Formats supportés

| Format | Code | Usages typiques | Moteur |
|---|---|---|---|
| **Thermique 80 mm / 58 mm** | `THERMAL_80` | Tickets de caisse, **multi-souches assurance (`.receipt-page-break` ou `htmlPages[]`)**, reçus, Tickets X/Z | Chromium natif (hauteur individuelle en microns par souche + avance massicot) |
| **Documents A4** | `A4` | Factures, bordereaux, reçus A4, états, balances (portrait & paysage sans double rotation), planches étiquettes A4 (4×10) | Chromium natif (HTML) / SumatraPDF 1:1 vérifié SHA-256 (PDF Windows) / `lp` (macOS/Linux) |
| **Étiqueteuse rouleau** | `LABEL_ROLL` | Étiquettes produits 50×30 mm (code-barres / QR) | SumatraPDF 1:1 (`noscale`) / `lp` / Chromium |

## Structure du dépôt

```text
.
├── lpm-desktop/                  # Agent arrière-plan (Tray + HTTP 127.0.0.1:17022) & lanceur Electron
│   ├── build-resources/          # Icônes Windows (.ico) & PNG LogaPrint
│   └── src/main/                 # Serveur HTTP CORS/PNA, sonde Windows UTF-8 cache USB, multi-souches, SumatraPDF
├── nextjs-integration/           # Module client Next.js / React (double transport Electron + HTTP Chrome/Edge)
├── angular-integration/          # Module client Angular + Material (double transport Electron + HTTP Chrome/Edge)
├── scripts/
│   └── integrate-logaprint.mjs   # Script générique d'intégration (--core-only, --dest, --alias, audit)
├── .github/workflows/            # CI tests (Ubuntu + Windows) + Build Release Windows (.exe)
├── INTEGRATION.md                # Guide détaillé et packaging Windows (.exe)
└── impression-imprimante-par-format.md
```

## Intégration rapide dans un projet existant

```bash
# Loga Pharma (Next.js + MUI 9, sans Tailwind, dans src/features/@printing avec alias src/*)
node scripts/integrate-logaprint.mjs ../lpm-frontend --core-only --dest=src/features/@printing --alias=src

# Projet Next.js standard (avec composants UI)
node scripts/integrate-logaprint.mjs ../mon-app-nextjs

# Projet Angular + Material
node scripts/integrate-logaprint.mjs ../mon-app-angular --dest=src/app/core/printing

# Projet React/Vite/Vue/Vanilla TS
node scripts/integrate-logaprint.mjs ../mon-app-ts --framework=ts
```

### Exemples d'appels côté client (Chrome / Edge ou fenêtre LogaPrint)

```ts
import { printerService } from 'src/features/@printing'; // ou '@/lib/printing'

// 1. Ticket thermique simple ou multi-souches (ex. client + assurance)
await printerService.printReceiptHtml(ticketHtmlAvecReceiptPageBreak);
// ou en lot explicite (chaque souche mesurée et coupée séparément) :
await printerService.printReceiptHtml([ticketClientHtml, soucheAssuranceHtml]);

// 2. Document A4 HTML ou PDF (orientation: 'auto' évite la double rotation sur les PDF paysage)
await printerService.printA4Html(documentHtml);
await printerService.printA4Pdf(pdfBlob);

// 3. Étiquettes produits PDF (rouleau 50×30 mm vs planche A4 4×10)
await printerService.printLabelPdf(pdfBlob, { labelMode: 'ROLL_50x30' });
await printerService.printLabelPdf(pdfBlob, { labelMode: 'SHEET_A4' });
```

### Mode zéro-suppression (`installWindowPrintInterceptor`)

Pour les projets utilisant déjà `window.print()` sur de nombreux écrans :

```ts
import { installWindowPrintInterceptor } from '@/lib/printing';

const handle = installWindowPrintInterceptor({
  defaultFormat: 'A4',
  resolveTarget: () =>
    window.location.pathname.includes('/ticket') ? 'THERMAL_80' : undefined,
});
```

## Démarrage en développement

```bash
cd lpm-desktop
npm install
npm run dev
# L'agent HTTP local écoute sur http://127.0.0.1:17022 — ouvrez simplement votre app dans Chrome / Edge
# (ex. http://localhost:3022 pour Loga Pharma ou http://localhost:4200 pour Swap Sacko).
# Optionnel : npm run dev -- --background (démarre directement dans la barre des tâches).
```

## Packaging installeur Windows (`.exe`) — Installation machine (`perMachine: true`)

```bash
cd lpm-desktop
npm install
npm run setup:sumatra   # Télécharge SumatraPDF 3.5.2 et vérifie son SHA-256
npm test
npm run dist:win        # Génère release/LogaPrint-Setup-2.0.0.exe (stockage partagé %PROGRAMDATA%\LogaPrint)
```

Configuration pré-déployée optionnelle (`default-config.json` à côté de `LogaPrint.exe`) :

```json
{
  "appTitle": "LogaPrint",
  "localPort": 17022,
  "allowPrivateLanOrigins": true,
  "allowedOrigins": ["http://192.168.1.50:3022"],
  "openAtLogin": true
}
```
