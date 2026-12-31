/**
 * Capture fidèle du DOM Angular courant (ou d'un élément ciblé) en document HTML
 * autonome prêt à être imprimé silencieusement par lpm-desktop (`window.lpmPrinter.printHtml`).
 *
 * Préserve :
 * - toutes les feuilles de style (<link rel="stylesheet"> avec URL absolue + <style> Angular),
 * - les attributs d'encapsulation Angular (_ngcontent-*, _nghost-*) et les styles FlexLayout,
 * - les URLs relatives (logos, images) via <base href="..."> et normalisation des src,
 * - les valeurs courantes des champs de formulaire (<input>, <textarea>, <select>),
 * - le rendu des graphiques <canvas> convertis en images PNG embarquées.
 *
 * Supprime :
 * - tous les <script> / <noscript> (empêche le re-bootstrap Angular dans la fenêtre cachée),
 * - les loaders (#fuse-splash-screen, ngx-loading) et overlays transitoires (menus/tooltips).
 */

function syncFormControls(liveRoot: Element, clonedRoot: Element): void {
    const liveInputs = liveRoot.querySelectorAll('input');
    const clonedInputs = clonedRoot.querySelectorAll('input');
    for (let i = 0; i < liveInputs.length && i < clonedInputs.length; i++) {
        const live = liveInputs[i] as HTMLInputElement;
        const cloned = clonedInputs[i] as HTMLInputElement;
        if (live.type === 'checkbox' || live.type === 'radio') {
            if (live.checked) {
                cloned.setAttribute('checked', 'checked');
            } else {
                cloned.removeAttribute('checked');
            }
        } else {
            cloned.setAttribute('value', live.value);
        }
    }

    const liveTextareas = liveRoot.querySelectorAll('textarea');
    const clonedTextareas = clonedRoot.querySelectorAll('textarea');
    for (let i = 0; i < liveTextareas.length && i < clonedTextareas.length; i++) {
        clonedTextareas[i].textContent = (liveTextareas[i] as HTMLTextAreaElement).value;
    }

    const liveSelects = liveRoot.querySelectorAll('select');
    const clonedSelects = clonedRoot.querySelectorAll('select');
    for (let i = 0; i < liveSelects.length && i < clonedSelects.length; i++) {
        const live = liveSelects[i] as HTMLSelectElement;
        const cloned = clonedSelects[i] as HTMLSelectElement;
        for (let j = 0; j < live.options.length && j < cloned.options.length; j++) {
            if (live.options[j].selected) {
                cloned.options[j].setAttribute('selected', 'selected');
            } else {
                cloned.options[j].removeAttribute('selected');
            }
        }
    }
}

function replaceCanvasesWithImages(liveRoot: Element, clonedRoot: Element): void {
    const liveCanvases = liveRoot.querySelectorAll('canvas');
    const clonedCanvases = clonedRoot.querySelectorAll('canvas');
    for (let i = 0; i < liveCanvases.length && i < clonedCanvases.length; i++) {
        const liveCanvas = liveCanvases[i] as HTMLCanvasElement;
        const clonedCanvas = clonedCanvases[i];
        try {
            const dataUrl = liveCanvas.toDataURL('image/png');
            const img = document.createElement('img');
            img.src = dataUrl;
            img.className = liveCanvas.className;
            const rect = liveCanvas.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                img.style.width = `${rect.width}px`;
                img.style.height = `${rect.height}px`;
            }
            if (clonedCanvas.parentNode) {
                clonedCanvas.parentNode.replaceChild(img, clonedCanvas);
            }
        } catch {
            // Canvas tainted (cross-origin) : on laisse l'élément tel quel
        }
    }
}

function absolutizeImages(liveRoot: Element, clonedRoot: Element): void {
    const liveImages = liveRoot.querySelectorAll('img');
    const clonedImages = clonedRoot.querySelectorAll('img');
    for (let i = 0; i < liveImages.length && i < clonedImages.length; i++) {
        const liveImg = liveImages[i] as HTMLImageElement;
        const clonedImg = clonedImages[i] as HTMLImageElement;
        const resolved = liveImg.currentSrc || liveImg.src;
        if (resolved) {
            clonedImg.setAttribute('src', resolved);
        }
    }
}

function prepareClonedHead(liveHead: HTMLHeadElement, clonedHead: HTMLHeadElement): void {
    // 1. Retirer scripts / noscript / liens preload JS
    const removable = clonedHead.querySelectorAll('script, noscript, link[rel="modulepreload"]');
    for (let i = 0; i < removable.length; i++) {
        const node = removable[i];
        if (node.parentNode) {
            node.parentNode.removeChild(node);
        }
    }

    // 2. Normaliser les <link rel="stylesheet"> avec leur href absolu
    const liveLinks = liveHead.querySelectorAll('link[rel="stylesheet"]');
    const clonedLinks = clonedHead.querySelectorAll('link[rel="stylesheet"]');
    for (let i = 0; i < liveLinks.length && i < clonedLinks.length; i++) {
        const absHref = (liveLinks[i] as HTMLLinkElement).href;
        if (absHref) {
            clonedLinks[i].setAttribute('href', absHref);
        }
    }

    // 3. Sérialiser les règles CSSOM des balises <style> dont le textContent serait vide
    const liveStyles = liveHead.querySelectorAll('style');
    const clonedStyles = clonedHead.querySelectorAll('style');
    for (let i = 0; i < liveStyles.length && i < clonedStyles.length; i++) {
        const liveStyle = liveStyles[i] as HTMLStyleElement;
        const clonedStyle = clonedStyles[i];
        if (!clonedStyle.textContent && liveStyle.sheet) {
            try {
                const rules = liveStyle.sheet.cssRules;
                const cssTexts: string[] = [];
                for (let j = 0; j < rules.length; j++) {
                    cssTexts.push(rules[j].cssText);
                }
                if (cssTexts.length > 0) {
                    clonedStyle.textContent = cssTexts.join('\n');
                }
            } catch {
                // Ignore les feuilles non lisibles
            }
        }
    }

    // 4. Garantir un <base href="..."> absolu en tête du <head>
    const existingBases = clonedHead.querySelectorAll('base');
    for (let i = 0; i < existingBases.length; i++) {
        const node = existingBases[i];
        if (node.parentNode) {
            node.parentNode.removeChild(node);
        }
    }
    const baseEl = document.createElement('base');
    baseEl.setAttribute('href', document.baseURI || window.location.href);
    clonedHead.insertBefore(baseEl, clonedHead.firstChild);

    // 5. Garde-fou CSS d'impression (masque splash screen, loaders, tooltips/menus CDK)
    const guardStyle = document.createElement('style');
    guardStyle.setAttribute('data-lpm-print-guard', 'true');
    guardStyle.textContent = [
        '@media print {',
        '  #fuse-splash-screen,',
        '  ngx-loading,',
        '  lpm-printer-status-badge,',
        '  .cdk-overlay-container .mat-tooltip-panel,',
        '  .cdk-overlay-container .mat-menu-panel {',
        '    display: none !important;',
        '  }',
        '}'
    ].join('\n');
    clonedHead.appendChild(guardStyle);
}

function stripNonPrintableNodes(root: Element): void {
    const removable = root.querySelectorAll('script, noscript, #fuse-splash-screen, ngx-loading');
    for (let i = 0; i < removable.length; i++) {
        const node = removable[i];
        if (node.parentNode) {
            node.parentNode.removeChild(node);
        }
    }
}

/**
 * Capture la page Angular complète telle qu'elle serait imprimée par `window.print()`,
 * en respectant toutes les règles `@media print` existantes.
 */
export function captureCurrentDocumentHtml(): string {
    const liveDocEl = document.documentElement;
    const clonedDocEl = liveDocEl.cloneNode(true) as HTMLElement;

    const clonedHead = clonedDocEl.querySelector('head') as HTMLHeadElement | null;
    if (clonedHead && document.head) {
        prepareClonedHead(document.head, clonedHead);
    }

    const clonedBody = clonedDocEl.querySelector('body');
    if (clonedBody && document.body) {
        syncFormControls(document.body, clonedBody);
        replaceCanvasesWithImages(document.body, clonedBody);
        absolutizeImages(document.body, clonedBody);
        stripNonPrintableNodes(clonedBody);
    }

    return `<!DOCTYPE html>\n${clonedDocEl.outerHTML}`;
}

/**
 * Capture uniquement un élément DOM par son ID (remplace les anciens `printElement()`
 * qui écrasaient `document.body.innerHTML` puis rechargeaient toute la page).
 */
export function captureElementHtml(elementId: string, title?: string): string | null {
    const liveEl = document.getElementById(elementId);
    if (!liveEl) {
        return null;
    }

    const clonedHead = document.head
        ? (document.head.cloneNode(true) as HTMLHeadElement)
        : document.createElement('head');
    if (document.head) {
        prepareClonedHead(document.head, clonedHead);
    }
    if (title) {
        let titleEl = clonedHead.querySelector('title');
        if (!titleEl) {
            titleEl = document.createElement('title');
            clonedHead.appendChild(titleEl);
        }
        titleEl.textContent = title;
    }

    const clonedEl = liveEl.cloneNode(true) as HTMLElement;
    syncFormControls(liveEl, clonedEl);
    replaceCanvasesWithImages(liveEl, clonedEl);
    absolutizeImages(liveEl, clonedEl);
    stripNonPrintableNodes(clonedEl);

    const htmlEl = document.createElement('html');
    const lang = document.documentElement.getAttribute('lang');
    if (lang) {
        htmlEl.setAttribute('lang', lang);
    }
    const bodyEl = document.createElement('body');
    bodyEl.className = document.body ? document.body.className : '';
    bodyEl.appendChild(clonedEl);
    htmlEl.appendChild(clonedHead);
    htmlEl.appendChild(bodyEl);

    return `<!DOCTYPE html>\n${htmlEl.outerHTML}`;
}
