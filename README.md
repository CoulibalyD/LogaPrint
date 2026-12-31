# LogaPrint — Solution d'impression silencieuse multi-formats

**LogaPrint** supprime la fenêtre `window.print()` du navigateur et route automatiquement chaque impression vers la bonne imprimante USB locale sur les postes Windows (sans aucune modification backend Spring Boot, sans CORS/PNA en HTTP LAN, et avec repli transparent sur `window.print()` hors Electron).

## Formats supportés

| Format | Code | Usages typiques | Moteur |
|---|---|---|---|
| **Thermique 80 mm / 58 mm** | `THERMAL_80` | Tickets de caisse, bons, reçus thermiques | Chromium natif (hauteur dynamique en microns) |
| **Documents A4** | `A4` | Factures, bordereaux, reçus A4, états, balances, planches étiquettes A4 (4×10) | Chromium natif (HTML) / SumatraPDF 1:1 (PDF Windows) / `lp` (macOS/Linux) |
| **Étiqueteuse rouleau** | `LABEL_ROLL` | Étiquettes produits 50×30 mm (code-barres / QR) | SumatraPDF 1:1 (`noscale`) / `lp` / Chromium |

## Structure du dépôt

```text
.
├── lpm-desktop/                  # Lanceur bureau Electron + TypeScript (Windows / macOS / Linux)
├── nextjs-integration/           # Module client Next.js / React (+ cœur pur TypeScript)
├── angular-integration/          # Module client Angular + Material (service + badge + modale)
├── scripts/
│   └── integrate-logaprint.mjs   # Script générique prêt à l'emploi pour intégrer LogaPrint dans un projet
├── INTEGRATION.md                # Guide d'intégration Next.js et packaging Windows (.exe)
└── impression-imprimante-par-format.md  # Étude d'architecture et comparaison des options
```

## Intégration rapide dans un projet existant (1 commande)

Le script `scripts/integrate-logaprint.mjs` (Node.js >= 18, 0 dépendance, macOS / Linux / Windows) détecte automatiquement **Next.js**, **Angular** ou **TypeScript pur**, copie les fichiers prêts à l'emploi et audite tous les `window.print()` / PDF existants du projet :

```bash
# Depuis un clone local de LogaPrint
node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet

# Options utiles
node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --dry-run
node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --framework=angular --dest=src/app/core/printing
node scripts/integrate-logaprint.mjs /chemin/vers/mon-projet --framework=ts --force
```

### Mode zéro-suppression (`installWindowPrintInterceptor`)

Si votre projet existant appelle déjà `window.print()` à de nombreux endroits, vous pouvez les rendre silencieux immédiatement sans les réécrire :

```ts
import { installWindowPrintInterceptor } from '@/lib/printing'; // ou './core/printing'

// Une seule fois au démarrage (AppComponent en Angular ou Client Provider en Next.js)
const handle = installWindowPrintInterceptor({
  defaultFormat: 'A4',
  // Optionnel : choisir dynamiquement selon la route (retourner null pour le natif)
  resolveTarget: () =>
    window.location.pathname.includes('/ticket') ? 'THERMAL_80' : undefined,
});
```

Vous pouvez aussi piloter le format directement depuis le HTML sans toucher au JS :

```html
<div data-logaprint-format="THERMAL_80" data-logaprint-width-mm="80">
  <!-- Contenu du ticket -->
</div>
```

## Démarrage rapide (développement)

```bash
cd lpm-desktop
npm install
LOGAPRINT_SERVER_URL=http://localhost:4200 npm run dev
# (alias LPM_SERVER_URL toujours supporté ; ou sans variable pour saisir l'URL dans l'UI)
```

Raccourci intégré à tout moment : **`Ctrl+Shift+S`** (Windows/Linux) ou **`Cmd+Shift+S`** (macOS) pour ouvrir l'écran de configuration serveur LAN & imprimantes du poste physique.

## Tests

```bash
# Lanceur bureau Electron
cd lpm-desktop && npm test

# Module client Next.js / TypeScript pur
cd nextjs-integration && npm test
```

## Packaging installeur Windows (`.exe`)

Sur une machine Windows :

```bash
cd lpm-desktop
npm install
npm run setup:sumatra   # Télécharge et vérifie (SHA-256) SumatraPDF.exe dans resources/bin/
npm test
npm run dist:win        # Génère release/LogaPrint-Setup-1.1.0.exe
```

Pour pré-configurer l'adresse du serveur LAN (et le titre de fenêtre optionnel) sans saisie sur chaque poste, déposez un fichier `default-config.json` à côté de l'exécutable :

```json
{
  "serverUrl": "http://192.168.1.50",
  "appTitle": "LogaPrint"
}
```

## Contrat JS exposé (`window.logaPrint` + alias `window.lpmPrinter`)

```ts
window.logaPrint = { // également exposé sous window.lpmPrinter (rétrocompatibilité)
  isDesktopApp: true,
  version: '1.1.0',
  getState(options?: { forceRefresh?: boolean }): Promise<WorkstationPrinterState>,
  setOverride(format: 'THERMAL_80' | 'A4' | 'LABEL_ROLL', printerName: string | null): Promise<WorkstationPrinterState>,
  resetOverrides(): Promise<WorkstationPrinterState>,
  printHtml({ format, html, options }): Promise<PrintResult>,
  printCurrentPage({ format, options }): Promise<PrintResult>,
  printPdf({ format, pdfBase64, options }): Promise<PrintResult>,
  printTestPage(format, printerNameOverride?): Promise<PrintResult>,
  openServerSetup(): Promise<void>,
};
```
