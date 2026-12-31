# Guide d'intégration — Impression silencieuse multi-formats Loga Pharma (LPM)

Ce dossier contient une solution **complète, testée et prête à intégrer** pour supprimer la fenêtre `window.print()` et router automatiquement chaque impression vers la bonne imprimante USB sur les postes Windows d'officine (**Thermique 80 mm**, **A4**, **Étiqueteuse 50×30 mm**).

> **Architecture retenue :** Mini-lanceur bureau Electron (`lpm-desktop`) + module client Next.js (`nextjs-integration`).  
> **Backend Spring Boot :** **0 modification nécessaire.**

---

## 1. Contenu livré

```text
├── lpm-desktop/                  # Application bureau Windows « Loga Pharma » (Electron + TS)
│   ├── src/main/
│   │   ├── index.ts              # Fenêtre principale, sécurité origines, menu, IPC
│   │   ├── config-store.ts       # Stockage local au POSTE PHYSIQUE (URL serveur + surcharges)
│   │   ├── windows-printer-probe.ts # Sonde Windows (.NET/WMI) pour lire les dimensions papier en mm
│   │   ├── printer-classifier.ts # Détection auto (THERMAL_80 / A4 / LABEL_ROLL) + filtre virtuelles
│   │   ├── html-printer.ts       # Impression silencieuse HTML (hauteur dynamique 80 mm)
│   │   ├── pdf-printer.ts        # Impression silencieuse PDF (SumatraPDF 1:1 Windows / lp macOS)
│   │   ├── print-queue.ts        # File séquentielle FIFO (évite collisions en cas de clics rapides)
│   │   └── test-pages.ts         # Pages de test calibrées 80 mm, A4 et 50×30 mm
│   ├── src/preload/index.ts      # Expose window.lpmPrinter (contextIsolation + sandbox)
│   ├── assets/setup.html         # Écran de config LAN + imprimantes (1er lancement / Ctrl+Shift+S)
│   └── scripts/download-sumatra.mjs # Télécharge SumatraPDF.exe pour l'installeur Windows
│
└── nextjs-integration/           # Code prêt à copier dans votre projet Next.js
    └── src/
        ├── lib/printing/
        │   ├── types.ts          # Contrat TypeScript + déclaration window.lpmPrinter
        │   ├── printer-service.ts # Façade principale (HTML, PDF, @react-pdf/renderer, fallback)
        │   ├── browser-fallback.ts # Repli propre window.print() via iframe caché hors Electron
        │   └── use-lpm-print.ts  # Hooks React ('use client') sans mismatch SSR
        └── components/printing/
            ├── PrinterStatusBadge.tsx   # Pastille statut pour la barre de navigation
            └── PrinterSettingsModal.tsx # Modale de réglage par poste + boutons « Tester »
```

---

## 2. Intégration dans votre projet Next.js (10 minutes)

### Étape 1 — Copier les fichiers dans votre frontend Next.js

Copiez les deux dossiers suivants dans votre projet Next.js (adaptez `src/` si votre projet n'utilise pas le dossier `src/`) :

- `nextjs-integration/src/lib/printing/` → `<votre-nextjs>/src/lib/printing/`
- `nextjs-integration/src/components/printing/` → `<votre-nextjs>/src/components/printing/`

Aucune dépendance npm supplémentaire n'est requise côté Next.js.

---

### Étape 2 — Remplacer `window.print()` dans vos pages / hooks existants

> **Rappel Next.js :** Appelez toujours `printerService` ou `useLpmPrint()` depuis un composant ou hook marqué `'use client'` (jamais depuis un Server Component ni une Route API).

#### A. Tickets thermiques 80 mm (`buildReceiptHtml` / `useReceiptPrint`)

**Avant :**
```ts
const w = window.open('', '_blank');
w?.document.write(html);
w?.print();
```

**Après :**
```ts
import { printerService } from '@/lib/printing';

export async function printReceipt(receiptData: ReceiptData) {
  const html = buildReceiptHtml(receiptData);
  const res = await printerService.printReceiptHtml(html, {
    paperWidthMm: 80,        // passer 58 si imprimante 58 mm
    thermalBottomFeedMm: 8,  // évite que le massicot coupe la dernière ligne
  });

  if (!res.success) {
    // Afficher un toast d'erreur avec res.errorMessage
    console.error(res.errorMessage);
  }
  return res;
}
```

#### B. Documents A4 HTML (`buildA4DocumentHtml`)

```ts
import { printerService } from '@/lib/printing';

const html = buildA4DocumentHtml(commandeData);
await printerService.printA4Html(html, {
  landscape: false,
  copies: 1,
});
```

#### C. Documents A4 PDF (`@react-pdf/renderer`)

```tsx
'use client';

import { pdf } from '@react-pdf/renderer';
import { useLpmPrint } from '@/lib/printing';
import { FactureClientPdf } from '@/components/pdf/FactureClientPdf';

export function BoutonImprimerFacture({ facture }: { facture: Facture }) {
  const { printReactPdf, isPrinting, lastError } = useLpmPrint();

  const handlePrint = async () => {
    await printReactPdf(
      () => pdf(<FactureClientPdf facture={facture} />).toBlob(),
      'A4',
      { scale: 'noscale', copies: 1 },
    );
  };

  return (
    <div>
      <button onClick={handlePrint} disabled={isPrinting}>
        {isPrinting ? 'Impression…' : 'Imprimer la facture'}
      </button>
      {lastError && <p className="text-sm text-red-600">{lastError}</p>}
    </div>
  );
}
```

#### D. Étiquettes produits (`@react-pdf/renderer` : planche A4 4×10 vs étiqueteuse 50×30 mm)

Le service distingue automatiquement les deux supports pour éviter d'envoyer une planche A4 sur l'étiqueteuse (ou l'inverse) :

```tsx
import { pdf } from '@react-pdf/renderer';
import { printerService } from '@/lib/printing';

// 1. Étiqueteuse thermique 50×30 mm -> route vers LABEL_ROLL (échelle 1:1 exacte)
await printerService.printReactPdf(
  () => pdf(<Etiquette50x30Pdf produits={items} />).toBlob(),
  { labelMode: 'ROLL_50x30' },
  { scale: 'noscale' },
);

// 2. Planche adhésive A4 (4×10) -> route automatiquement vers l'imprimante A4
await printerService.printReactPdf(
  () => pdf(<PlancheEtiquettesA4Pdf produits={items} />).toBlob(),
  { labelMode: 'SHEET_A4' },
  { scale: 'noscale' },
);
```

#### E. Ajouter la pastille & la modale de réglage dans votre Navbar

Dans votre composant barre de navigation (Client Component) :

```tsx
'use client';

import { PrinterStatusBadge } from '@/components/printing/PrinterStatusBadge';

export function Navbar() {
  return (
    <header className="flex items-center justify-between px-4 py-2">
      {/* ... votre menu existant ... */}
      <PrinterStatusBadge />
    </header>
  );
}
```

Le technicien ou le pharmacien peut ainsi, depuis n'importe quel poste :
- voir les 3 imprimantes résolues (`THERMAL_80`, `A4`, `LABEL_ROLL`),
- forcer manuellement une imprimante **pour ce poste physique uniquement** (même si un autre vendeur se connecte ensuite),
- imprimer une **page de test calibrée** en 1 clic pour chaque format.

---

## 3. Tester dès maintenant en local (développement)

1. Démarrez votre backend Spring Boot et votre frontend Next.js (ex. `http://localhost:3000`).
2. Lancez le lanceur Electron pointant vers votre dev server :

```bash
cd lpm-desktop
LPM_SERVER_URL=http://localhost:3000 npm run dev
```

*(Si vous lancez simplement `npm run dev` sans `LPM_SERVER_URL`, l'écran de configuration intégré s'ouvre pour saisir l'adresse et tester les imprimantes.)*

---

## 4. Construire l'installeur Windows (`.exe`) pour les officines

Sur une machine Windows (recommandé pour le packaging final) :

```bash
cd lpm-desktop
npm install

# 1. Télécharge SumatraPDF.exe dans resources/bin/ (indispensable pour PDF A4 & 50×30 mm 1:1)
npm run setup:sumatra

# 2. Exécute les tests unitaires
npm test

# 3. Génère l'installeur Windows NSIS (raccourci bureau « Loga Pharma »)
npm run dist:win
```

Le fichier généré se trouve dans :
`lpm-desktop/release/Loga-Pharma-Setup-1.0.0.exe`

### Déploiement zéro saisie en officine (optionnel)
Si vous installez le lanceur sur 5 ou 10 postes d'une même pharmacie, vous pouvez :
- soit saisir une seule fois `http://<IP_SERVEUR>` sur l'écran de premier lancement ;
- soit déposer un fichier `default-config.json` à côté de `Loga Pharma.exe` :

```json
{
  "serverUrl": "http://192.168.1.50:3000"
}
```

---

## 5. Synthèse des problèmes terrain résolus

| Problème terrain en officine | Solution implémentée |
|---|---|
| Fenêtre `window.print()` à chaque impression | Impression silencieuse native Electron (`silent: true`) |
| 1 seule imprimante mémorisée par navigateur | Routage strict par format (`THERMAL_80`, `A4`, `LABEL_ROLL`) |
| Serveur Docker Linux en HTTP LAN (`http://<IP>`) | Zéro CORS / zéro PNA / zéro HTTPS requis / zéro modif Spring |
| Collision thermique 80 mm vs étiqueteuse 50×30 mm | Détection dimensions papier réelles Windows (.NET) + règles marques dédiées (ex. `Xprinter XP-80C` vs `XP-365B`, `Zebra ZD220`) |
| Étiquettes planche A4 (4×10) vs rouleau 50×30 mm | Paramètre `labelMode: 'SHEET_A4' \| 'ROLL_50x30'` qui route les planches sur A4 |
| Pilotes thermiques chinois qui remontent « A4 » | Priorité des motifs modèles/marques POS sur la taille A4 générique + surcharge manuelle par poste |
| Imprimantes virtuelles (Print to PDF, Fax, OneNote) | Exclues automatiquement de l'auto-détection (mais sélectionnables manuellement en test) |
| Hauteur variable des tickets 80 mm | Calcul dynamique en microns de `scrollHeight` + avance papier configurable (`thermalBottomFeedMm`) |
| PDF `@react-pdf/renderer` (marges/pages blanches) | Impression 1:1 (`noscale`) via SumatraPDF embarqué (Windows) ou `lp` (macOS/Linux) |
| Vendeurs qui changent de poste | Configuration persistée localement sur le PC (`%APPDATA%/Loga Pharma/workstation-config.json`) |
| Deux clics rapides au comptoir | File séquentielle FIFO (`SequentialPrintQueue`) |
| Ouverture depuis navigateur classique / tablette | Fallback automatique et transparent vers `window.print()` (iframe caché) |
| Changement d'IP LAN ou redémarrage serveur Docker | Bascule automatique vers `setup.html` (ou raccourci `Ctrl+Shift+S`) |
