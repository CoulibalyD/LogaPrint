# Impression silencieuse multi-formats — Swap Sacko (`swap-sacko-frontend` + `lpm-desktop`)

Cette intégration permet d'imprimer **silencieusement (0 popup)** sur les postes Windows équipés d'imprimantes USB locales via le lanceur bureau Electron (`lpm-desktop`), tout en conservant un **repli transparent sur `window.print()`** lorsque l'application est ouverte dans un navigateur classique (Chrome, Edge, Safari, tablette).

> **Backend Spring Boot (`swap-sacko-backend`) :** aucune modification nécessaire.

---

## 1. Ce qui a été intégré dans `swap-sacko-frontend`

### Module d'impression — `src/@externals/loga/printing/`
- `types.ts` : contrat TypeScript strict (`window.lpmPrinter`, `PrintFormat`, `WorkstationPrinterState`, `PrintResult`, etc.).
- `browser-fallback.ts` : repli propre via iframe caché pour HTML et PDF hors Electron (jamais bloqué par l'anti-popup).
- `printer-service.ts` : façade pure TypeScript (0 dépendance Angular, conversion base64 sécurisée par blocs).
- `dom-snapshot.ts` : capture fidèle du DOM Angular courant (`captureCurrentDocumentHtml`) ou d'un élément ciblé (`captureElementHtml`) avec préservation des styles `@media print`, feuilles CSS, attributs Angular, images absolues, valeurs de champs et `<canvas>`.
- `lpm-printer.service.ts` : service Angular `@Injectable({ providedIn: 'root' })` exposant :
  - `printCurrentPage(format = 'A4', options?)` — remplace `window.print()`,
  - `printElementById(elementId, format = 'A4', options?)` — remplace les anciens `printElement()` sans détruire le DOM,
  - `printA4Html(html, options?)` & `printReceiptHtml(html, options?)` (thermique 80 mm / 58 mm),
  - `printA4Pdf(pdfInput, options?)` & `printLabelPdf(pdfInput, { labelMode: 'ROLL_50x30' | 'SHEET_A4' })`,
  - `printPdfFromUrl(url, format = 'A4', options?)` — télécharge un PDF Spring Boot en `Blob` (avec JWT) et l'imprime en 1:1 (`noscale`).
- `printer-status-badge/` & `printer-settings-dialog/` : pastille de statut dans la `toolbar` principale + modale Material pour visualiser les imprimantes détectées sur le poste physique, forcer une imprimante par format (`A4`, `THERMAL_80`, `LABEL_ROLL`), rafraîchir l'USB et imprimer une page de test calibrée.

### Points d'impression migrés (48 emplacements)
- **Tous les reçus, bordereaux, factures, fiches, balances et états HTML A4** (43 composants) : routés via `printCurrentPage('A4')` ; les 9 écrans qui suivent le compteur d'impressions (`ORIGINAL` / `DUPLICATA` via `_service.onPrint(id)`) n'incrémentent le compteur qu'en cas de succès effectif de l'impression.
- **`transfer-common-dashboard`** : le tableau HTML généré est imprimé via `printA4Html()` (plus de `window.open('', '_blank')`).
- **Factures fournisseur JasperReports PDF** (`achat-display-form`, `facturation-article`) : téléchargement `Blob` via `HttpClient` + `printPdfFromUrl(..., 'A4')` (SumatraPDF 1:1 sous Windows dans Electron, ou iframe/onglet hors Electron).
- **`GenericPersistenceComponent.printElement()` et `AbstractComponent.printElement()`** : capture propre sans écraser `document.body.innerHTML` ni recharger la page.

---

## 2. Utilisation pour de futurs formats (Thermique 80 mm / Étiquettes 50×30 mm)

Injectez `LpmPrinterService` dans n'importe quel composant :

```ts
constructor(private lpmPrinter: LpmPrinterService) {}

// Ticket thermique 80 mm (ou 58 mm)
await this.lpmPrinter.printReceiptHtml(ticketHtml, {
    paperWidthMm: 80,
    thermalBottomFeedMm: 8
});

// Étiquettes PDF sur étiqueteuse rouleau 50×30 mm
await this.lpmPrinter.printLabelPdf(pdfBlob, {
    labelMode: 'ROLL_50x30',
    scale: 'noscale'
});

// Planche d'étiquettes PDF sur imprimante A4
await this.lpmPrinter.printLabelPdf(pdfBlob, {
    labelMode: 'SHEET_A4',
    scale: 'noscale'
});
```

---

## 3. Lancement en développement et en production avec `lpm-desktop`

`lpm-desktop` ne nécessite aucune modification : il suffit de pointer son URL serveur vers Swap Sacko.

### Développement local
1. Démarrez le backend Spring Boot (`swap-sacko-backend`) et le frontend Angular (`swap-sacko-frontend` sur `http://localhost:4200`).
2. Lancez le lanceur Electron :

```bash
cd "../imprim loga pharma/lpm-desktop"
LPM_SERVER_URL=http://localhost:4200 npm run dev
```

*(Ou lancez simplement `npm run dev` puis saisissez `http://localhost:4200` dans l'écran de configuration intégré, accessible à tout moment via `Ctrl+Shift+S` / `Cmd+Shift+S`.)*

### Production LAN Windows
1. Générez l'installeur Windows (sur un poste Windows) :
   ```bash
   cd "../imprim loga pharma/lpm-desktop"
   npm install
   npm run setup:sumatra
   npm test
   npm run dist:win
   ```
2. Sur chaque poste client Windows :
   - Installez l'exécutable généré dans `lpm-desktop/release/`.
   - Au premier lancement, saisissez l'adresse LAN de Swap Sacko (ex. `http://192.168.1.50`), ou déposez un fichier `default-config.json` à côté de l'exécutable :
     ```json
     {
       "serverUrl": "http://192.168.1.50"
     }
     ```
   - Depuis la barre supérieure de Swap Sacko, cliquez sur la pastille imprimantes pour vérifier la détection automatique, forcer une imprimante propre au poste physique ou lancer une page de test.
