# Choix de l'imprimante par défaut selon le format (détection imprimante thermique) — Étude des options

## 1. Contexte et problème réel dans Loga Pharma (LPM)

### Formats d'impression dans LPM
LPM imprime aujourd'hui **3 familles de documents** :

| Format | Documents concernés | Mécanisme d'impression |
|---|---|---|
| **Ticket thermique (`THERMAL` — 80 mm)** | Tickets de vente, bons de promesse, reçus d'encaissement / règlement / lettrages, Tickets X et Z | HTML (`buildReceiptHtml` / `useReceiptPrint`) |
| **Document `A4`** | Bons de commande, bordereaux de réception, factures fournisseur, réclamations / situations, alertes PharmaML, bordereaux de remise d'espèces, factures client / proforma / assurance, inventaires, mouvements de stock, lots périmés, balances tiers | HTML (`buildA4DocumentHtml`) et PDF (`@react-pdf/renderer`) |
| **Étiquettes (`LABEL`)** | Étiquettes produits code-barres / QR code (planche A4 4×10 ou étiqueteuse 50×30 mm) | PDF (`@react-pdf/renderer`) |

### Contraintes terrain en officine
1. **Imprimantes branchées en USB** directement sur les postes Windows (comptoirs et bureau).
2. **Serveur Docker Linux sur le LAN en HTTP** (`http://<IP>`). Le backend `lpm-backend` n'a donc aucun accès physique aux ports USB des postes clients.
3. **Mobilité des opérateurs** : les vendeurs changent fréquemment de poste ; l'imprimante dépend du **poste physique**, pas de l'utilisateur.
4. **Limite de sécurité des navigateurs web (`window.print()`)** : JavaScript dans Chrome / Edge / Firefox ne peut ni lister les imprimantes OS, ni détecter une imprimante thermique, ni choisir l'imprimante cible sans popup. Chrome/Edge mémorise une **seule dernière imprimante par profil** : imprimer un document A4 redirige ensuite les tickets de vente vers la laser A4 (et inversement).

---

## 2. Tableau comparatif des 7 options

| Option | Couplage | Compatible USB sur PC Windows | Compatible HTTP LAN (`http://<IP>`) | Détection auto + 0 popup | Déploiement par PC |
|---|---|---|---|---|---|
| **1. Zéro code (2 navigateurs / profils)** | **Nul** | Oui | Oui | Non (manuel sur poste mixte) | Aucun |
| **2. Mini-lanceur bureau (Electron)** | **Très faible** | Oui | Oui | Oui (100 %) | 1 `.exe` bureau (comme WinPharma) |
| **3. Mini-agent local Loga (Java 21 / Go)** | **Faible** | Oui | Oui | Oui (100 %) | 1 dossier + `install.bat` |
| **4. QZ Tray** | **Fort** | Oui | Oui | Oui (avec certificat) | QZ Tray + `install-qz-cert.bat` |
| **5. Backend réseau (TCP 9100 / IPP / CUPS)** | **Moyen (réseau)** | Non (réseau IP uniquement) | Oui | Oui | Aucun (mais imprimantes Ethernet) |
| **6. Extension Chrome + Native Messaging** | **Élevé** | Oui | Oui | Oui | Extension + binaire + Registre |
| **7. WebUSB / WebSerial** | **Bloquant (OS / HTTPS)** | Non (casse pilote Windows) | Non (HTTPS requis) | Non (A4 non géré) | Pilote WinUSB (Zadig) |

---

## 3. Analyse détaillée de chaque option

### Option 1 — Zéro code : imprimante par défaut Windows + 2 navigateurs (ou 2 profils) sur les postes mixtes

- **Principe** :
  - Postes comptoir (tickets uniquement) : imprimante thermique USB définie comme imprimante par défaut Windows (optionnellement raccourci Chrome `--kiosk-printing` pour supprimer la popup).
  - Postes bureau (A4 uniquement) : imprimante laser A4 définie comme imprimante par défaut Windows.
  - Postes mixtes (les deux imprimantes USB sur le même PC) : utiliser **Chrome** pour le comptoir (reste mémorisé sur la thermique) et **Edge** pour les achats/bureau (reste mémorisé sur la A4), ou deux profils Chrome distincts.
- **Couplage** : **Aucun** (0 backend, 0 frontend, 0 outil tiers, 0 certificat).
- **Avantages** :
  - Zéro ligne de code à maintenir, zéro risque de régression.
  - Opérationnel immédiatement avec toutes les imprimantes USB existantes.
  - Zéro installation supplémentaire sur les postes.
- **Inconvénients** :
  - Aucune détection automatique dans LPM.
  - Dépend de la discipline de l'utilisateur sur un poste mixte (imprimer un A4 dans Chrome comptoir écrase la thermique mémorisée).

---

### Option 2 — Mini-lanceur bureau « Loga Pharma » (Electron, ~100 lignes)

- **Principe** :
  - Une petite application desktop Windows (icône « Loga Pharma » sur le bureau, comme WinPharma) qui charge simplement l'URL `http://<IP>` de LPM.
  - Le processus natif expose une petite API (`window.lpmPrinter`) à la page web : Chromium intégré liste nativement les imprimantes Windows (`webContents.getPrintersAsync()`) et imprime silencieusement HTML et PDF sur l'imprimante du format demandé (`webContents.print({ silent: true, deviceName })`).
  - Si LPM est ouvert dans Chrome normal, repli automatique sur `window.print()`.
- **Couplage** : **Très faible** — **0 modification backend**, **0 certificat**, **0 service d'arrière-plan**, **0 CORS**, **0 dépendance QZ Tray**.
- **Avantages** :
  - **1 seul installeur Windows** sur le poste (pas de Java, pas de QZ Tray, pas de certificat).
  - Moteur de rendu Chromium natif : rendu HTML/CSS/Flexbox/PDF identique au pixel près, sans Edge headless ni PDFBox.
  - Détection automatique (`THERMAL`, `A4`, `LABEL`) + impression silencieuse instantanée.
  - Expérience familière pour les officines venant de WinPharma.
- **Inconvénients** :
  - Binaire Electron à empaqueter/distribuer (~80–100 Mo).
  - Les postes mixtes doivent ouvrir LPM via l'icône bureau pour bénéficier de l'impression silencieuse (pas d'onglets navigateur natifs sauf si ajoutés).

---

### Option 3 — Mini-agent local Loga (`lpm-print-agent` sur `127.0.0.1:17022`)

- **Principe** :
  - Un micro-serveur HTTP local (~200 lignes Java 21 sans Spring Boot, ou binaire Go autonome) lancé automatiquement à l'ouverture de session Windows (pas en service `LocalSystem`, afin de voir aussi les imprimantes partagées de la session utilisateur).
  - Expose 2 endpoints locaux (`GET /printers`, `POST /print`).
  - Détecte les imprimantes thermiques via les **dimensions papier réelles du pilote OS** (`MediaPrintableArea` ≤ 90 mm) + heuristique sur le nom.
  - Imprime les PDF directement via **Apache PDFBox** et convertit le HTML en PDF via **Edge/Chrome headless** déjà présent sur Windows avant impression PDFBox.
- **Couplage** : **Faible** — **0 modification backend**, **0 certificat**, **0 outil tiers**. Uniquement l'appel local `127.0.0.1:17022` depuis `printer-services.ts` (avec repli automatique navigateur si absent).
- **Avantages** :
  - Les utilisateurs conservent **Chrome / Edge** et leurs onglets habituels.
  - **Détection matérielle la plus fiable** (largeur papier réelle du pilote en mm, pas seulement le nom).
  - 100 % dans la stack Loga (Java 21, Maven, JUnit 5), 0 licence, 0 popup.
  - Fonctionne en HTTP LAN avec imprimantes USB locales et partagées.
- **Inconvénients** :
  - Un petit utilitaire supplémentaire à maintenir et déployer sur les postes mixtes (+ mini-JRE `jlink` ~35 Mo si Java 21 n'est pas installé sur le PC).
  - Latence de ~0,3–0,7 s sur le HTML (conversion Edge headless → PDFBox).
  - Gestion des headers CORS et Private Network Access (`Access-Control-Allow-Private-Network: true`) à assurer côté agent.

---

### Option 4 — QZ Tray

- **Principe** :
  - Logiciel tiers open-source (LGPL) **QZ Tray** installé sur chaque poste Windows (`ws://localhost:8182`).
  - Paquet npm `qz-tray` côté frontend + 2 endpoints de signature RSA côté `lpm-backend` (`GET /printers/qz/certificate`, `POST /printers/qz/sign`) + certificat public `override.crt` déployé sur chaque poste Windows via `install-qz-cert.bat` pour supprimer la popup « Untrusted website ».
- **Couplage** : **Fort** — lie à la fois le **frontend**, le **backend** (clé privée RSA), un **logiciel tiers** (QZ Tray) et un **déploiement certificat admin** sur chaque poste Windows.
- **Avantages** :
  - Aucun moteur d'impression OS maison à développer.
  - Prend en charge HTML, PDF, et ouvre la porte au RAW **ESC/POS** (tiroir-caisse, coupe papier) et **ZPL** (étiquettes Zebra).
  - Les utilisateurs conservent Chrome / Edge.
- **Inconvénients** :
  - **Couplage opérationnel élevé** : génération OpenSSL, déploiement clé privée sur le serveur, copie `override.crt` en administrateur sur chaque PC + redémarrage QZ Tray + clic « Remember » (sinon popup rouge à chaque impression, ou licence commerciale payante).
  - Détection thermique limitée au nom et au nom de pilote (`qz.printers.details()`).
  - Rendu HTML via JavaFX WebView pouvant présenter de légers écarts CSS avec Chrome (ex. sélecteur `:has()`).

---

### Option 5 — Impression centralisée côté `lpm-backend` (réseau IP / TCP 9100 / IPP / CUPS)

- **Principe** :
  - `lpm-backend` gère un référentiel d'imprimantes réseau (entité `Printer`) et envoie directement les jobs sur le LAN (socket TCP 9100 pour thermiques Ethernet, IPP 631 / CUPS pour A4).
  - Chaque poste choisit une fois son poste physique / profil d'imprimantes dans LPM.
- **Couplage** : **Moyen (côté infrastructure réseau)** — zéro logiciel sur les postes clients.
- **Avantages** :
  - Zéro installation sur les PC Windows (fonctionne aussi depuis tablettes/mobiles).
  - Administration centralisée et traçable dans LPM (RBAC).
- **Inconvénients** :
  - **Incompatible avec des imprimantes USB branchées sur les PC Windows** quand `lpm-backend` tourne dans Docker Linux sur un serveur dédié (impose de remplacer les imprimantes par des modèles Ethernet IP fixe, ou de maintenir un partage réseau Windows SMB/CUPS très fragile).
  - Nécessite de convertir le HTML côté serveur ou d'envoyer uniquement du PDF/ESC-POS.

---

### Option 6 — Extension Chrome / Edge + Native Messaging

- **Principe** :
  - Une extension navigateur maison communique avec un petit exécutable natif local sur Windows via le protocole *Native Messaging* de Chrome/Edge (stdin/stdout, sans port HTTP).
- **Couplage** : **Élevé** — extension navigateur + exécutable natif + manifeste Registre Windows (`HKLM`/`HKCU`) + politique Chrome/Edge pour autoriser une extension hors Store.
- **Avantages** :
  - Aucun port HTTP local ni sujet CORS.
  - Reste intégré dans Chrome / Edge.
- **Inconvénients** :
  - Déploiement Windows plus complexe que le mini-agent (Chrome bloque ou affiche des alertes sur les extensions non publiées sans stratégie GPO).
  - Plus complexe à maintenir que l'Option 2 ou l'Option 3 pour un résultat identique.

---

### Option 7 — WebUSB / WebSerial (100 % navigateur)

- **Principe** :
  - Le navigateur accède directement au périphérique USB (`navigator.usb`) ou port série (`navigator.serial`) pour envoyer des commandes ESC/POS brutes à la thermique.
- **Couplage** : **Bloquant dans le contexte LPM**.
- **Avantages** :
  - Aucun agent local à installer.
  - Impression thermique quasi instantanée + contrôle du tiroir-caisse.
- **Inconvénients** :
  - **Exige HTTPS** (inaccessible sur `http://<IP>` en LAN sans flag Chrome non sécurisé).
  - **Conflit pilote Windows** : oblige à remplacer le pilote constructeur par WinUSB (Zadig), ce qui rend l'imprimante inutilisable par les autres logiciels Windows.
  - **Ne gère pas les imprimantes A4 classiques** (laser / jet d'encre).
  - Impose de réécrire tous les tickets HTML en commandes ESC/POS brutes.

---

## 4. Matrice de décision rapide

| Objectif prioritaire | Option recommandée |
|---|---|
| **Zéro couplage, zéro maintenance, mise en prod immédiate** (peu de postes mixtes) | **Option 1** (imprimante défaut OS + 2 navigateurs sur postes mixtes) |
| **100 % auto USB + couplage minimal + expérience proche WinPharma** (1 seul `.exe`, 0 backend, 0 certificat) | **Option 2** (Mini-lanceur Electron) |
| **100 % auto USB + garder Chrome/Edge + 0 backend + 0 certificat + meilleure détection thermique** | **Option 3** (Mini-agent local Loga) |
| **Garder Chrome/Edge + zéro exécutable OS maison + besoin futur ESC/POS / ZPL / tiroir-caisse** | **Option 4** (QZ Tray) |
| **Parc 100 % imprimantes réseau Ethernet (IP fixe), zéro installation poste** | **Option 5** (Impression serveur `lpm-backend`) |
