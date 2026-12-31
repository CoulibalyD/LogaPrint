/**
 * Intercepteur global prêt à l'emploi pour `window.print()`.
 *
 * Permet d'interfacer un projet Angular (ou TypeScript pur) existant avec LogaPrint
 * sans supprimer les appels `window.print()` existants :
 * - Dans le lanceur bureau Electron (`window.lpmPrinter`) : capture le DOM courant
 *   (ou l'élément ciblé) et imprime silencieusement vers le format résolu.
 * - Hors Electron (Chrome, Edge, Safari, tablette) : appelle le `window.print()` natif.
 *
 * Supporte le routage multi-formats sans réécriture via :
 * 1. `resolveTarget()` (fonction dynamique par route / état applicatif), ou
 * 2. l'attribut HTML `data-logaprint-format="THERMAL_80" | "A4" | "LABEL_ROLL"`
 *    (optionnellement combiné à `data-logaprint-width-mm="80"` ou `data-logaprint-isolate="true"`).
 */

import { captureCurrentDocumentHtml, captureElementHtml } from './dom-snapshot';
import { isDesktopPrintAvailable, printerService } from './printer-service';
import { PrintFormat, PrintHtmlOptions, PrintResult } from './types';

export interface ResolvedPrintTarget {
    format: PrintFormat;
    options?: PrintHtmlOptions;
    /** Si défini, capture uniquement cet élément DOM par son ID au lieu de toute la page */
    elementId?: string;
    /** Titre optionnel si `elementId` est utilisé */
    title?: string;
}

export interface WindowPrintInterceptorOptions {
    /** Format utilisé par défaut si aucun resolver ni attribut DOM n'est trouvé (défaut : 'A4') */
    defaultFormat?: PrintFormat;
    /**
     * Décide dynamiquement du format à chaque `window.print()`.
     * Retourner `null` force le passage direct au `window.print()` natif.
     */
    resolveTarget?: () => PrintFormat | ResolvedPrintTarget | null | undefined;
    /** Nom de l'attribut HTML inspecté sur le DOM actif (défaut : 'data-logaprint-format') */
    formatAttribute?: string;
    /** Options HTML par défaut transmises à `printerService.printHtml()` */
    defaultHtmlOptions?: PrintHtmlOptions;
    /** Si true (défaut), n'intercepte que lorsque le lanceur bureau Electron est actif */
    onlyInDesktopApp?: boolean;
    /** Si true (défaut), bascule vers le `window.print()` natif si aucune imprimante n'est détectée */
    fallbackToNativeOnMissingPrinter?: boolean;
    /** Si true, bascule vers le `window.print()` natif même en cas d'erreur spooler */
    fallbackToNativeOnError?: boolean;
    /** Callback exécuté à la fin de chaque impression interceptée */
    onPrintComplete?: (result: PrintResult) => void;
    /** Callback exécuté uniquement si l'impression interceptée échoue */
    onPrintError?: (result: PrintResult) => void;
}

export interface WindowPrintInterceptorHandle {
    /** Restaure le `window.print` natif d'origine */
    uninstall: () => void;
    /** Indique si cet intercepteur est toujours actif */
    isInstalled: () => boolean;
    /** Déclenche toujours le `window.print()` natif sans passer par l'intercepteur */
    printNative: () => void;
}

const VALID_FORMATS: readonly PrintFormat[] = ['THERMAL_80', 'A4', 'LABEL_ROLL'];

let nativeWindowPrint: (() => void) | null = null;
let nativeWindowOwner: Window | null = null;
let currentUninstall: (() => void) | null = null;

function isPrintFormat(value: unknown): value is PrintFormat {
    return typeof value === 'string' && (VALID_FORMATS as readonly string[]).indexOf(value) !== -1;
}

function dispatchWindowEvent(eventName: 'beforeprint' | 'afterprint'): void {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') {
        return;
    }
    try {
        if (typeof Event === 'function') {
            window.dispatchEvent(new Event(eventName));
        }
    } catch {
        // Ignore dans les environnements sans constructeur Event
    }
}

function detectTargetFromDom(formatAttribute: string): ResolvedPrintTarget | null {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return null;
    }

    const marker = document.querySelector(`[${formatAttribute}]`);
    if (!marker) {
        return null;
    }

    const rawFormat = (marker.getAttribute(formatAttribute) || '').trim().toUpperCase();
    if (!isPrintFormat(rawFormat)) {
        return null;
    }

    const options: PrintHtmlOptions = {};
    const widthAttr = marker.getAttribute('data-logaprint-width-mm');
    if (widthAttr) {
        const parsedWidth = Number(widthAttr);
        if (Number.isFinite(parsedWidth) && parsedWidth > 0) {
            options.paperWidthMm = parsedWidth;
        }
    }

    const feedAttr = marker.getAttribute('data-logaprint-feed-mm');
    if (feedAttr) {
        const parsedFeed = Number(feedAttr);
        if (Number.isFinite(parsedFeed) && parsedFeed >= 0) {
            options.thermalBottomFeedMm = parsedFeed;
        }
    }

    const landscapeAttr = marker.getAttribute('data-logaprint-landscape');
    if (landscapeAttr === 'true') {
        options.landscape = true;
    }

    const copiesAttr = marker.getAttribute('data-logaprint-copies');
    if (copiesAttr) {
        const parsedCopies = Number(copiesAttr);
        if (Number.isFinite(parsedCopies) && parsedCopies >= 1) {
            options.copies = Math.floor(parsedCopies);
        }
    }

    const isolate = marker.getAttribute('data-logaprint-isolate') === 'true';
    const elementId = isolate && marker.id ? marker.id : undefined;

    return {
        format: rawFormat,
        options,
        elementId
    };
}

/**
 * Appelle le vrai `window.print()` natif du navigateur, même si l'intercepteur est installé.
 */
export function invokeNativeWindowPrint(): void {
    if (typeof window === 'undefined') {
        return;
    }
    if (nativeWindowPrint && nativeWindowOwner === window) {
        nativeWindowPrint.call(window);
        return;
    }
    if (typeof window.print === 'function') {
        window.print();
    }
}

/**
 * Installe l'intercepteur global `window.print()` (idempotent).
 * À appeler une seule fois au démarrage de l'application (ex. `AppComponent` ou `main.ts`).
 */
export function installWindowPrintInterceptor(
    options: WindowPrintInterceptorOptions = {}
): WindowPrintInterceptorHandle {
    if (typeof window === 'undefined') {
        return {
            uninstall: (): void => undefined,
            isInstalled: (): boolean => false,
            printNative: (): void => undefined
        };
    }

    if (currentUninstall) {
        currentUninstall();
    }

    if ((!nativeWindowPrint || nativeWindowOwner !== window) && typeof window.print === 'function') {
        nativeWindowPrint = window.print.bind(window);
        nativeWindowOwner = window;
    }

    const defaultFormat: PrintFormat = options.defaultFormat ?? 'A4';
    const formatAttribute = options.formatAttribute ?? 'data-logaprint-format';
    const onlyInDesktopApp = options.onlyInDesktopApp ?? true;
    const fallbackMissing = options.fallbackToNativeOnMissingPrinter ?? true;
    const fallbackError = options.fallbackToNativeOnError ?? false;

    let active = true;

    // Préchauffe la détection de l'agent HTTP local (Chrome / Edge) dès l'installation
    void printerService.checkAvailability(false);

    const interceptedPrint = (): void => {
        if (onlyInDesktopApp && !isDesktopPrintAvailable()) {
            invokeNativeWindowPrint();
            return;
        }

        let resolved: ResolvedPrintTarget | null = null;
        if (options.resolveTarget) {
            const fromResolver = options.resolveTarget();
            if (fromResolver === null) {
                invokeNativeWindowPrint();
                return;
            }
            if (typeof fromResolver === 'string') {
                resolved = { format: fromResolver };
            } else if (fromResolver) {
                resolved = fromResolver;
            }
        }

        if (!resolved) {
            resolved = detectTargetFromDom(formatAttribute) ?? { format: defaultFormat };
        }

        const format = resolved.format;
        const mergedOptions: PrintHtmlOptions = {
            ...(options.defaultHtmlOptions || {}),
            ...(resolved.options || {}),
            fallbackToBrowserOnMissingPrinter: false,
            fallbackToBrowserOnError: false
        };

        const target = resolved;
        dispatchWindowEvent('beforeprint');

        const runPrint = async (): Promise<PrintResult> => {
            if (!target.elementId) {
                const nativePageRes = await printerService.printCurrentPageNative(format, mergedOptions);
                if (nativePageRes) {
                    return nativePageRes;
                }
            }

            const html = target.elementId
                ? captureElementHtml(target.elementId, target.title)
                : captureCurrentDocumentHtml();

            if (!html) {
                return {
                    success: false,
                    format,
                    errorCode: 'INVALID_PAYLOAD',
                    errorMessage: target.elementId
                        ? `Zone d'impression introuvable (#${target.elementId}).`
                        : 'Impossible de capturer le contenu HTML de la page.'
                };
            }

            return await printerService.printHtml(format, html, mergedOptions);
        };

        void runPrint()
            .then((result) => {
                const shouldFallback =
                    !result.success &&
                    ((result.errorCode === 'NO_PRINTER_FOR_FORMAT' && fallbackMissing) ||
                        (result.errorCode !== 'NO_PRINTER_FOR_FORMAT' && fallbackError));

                if (shouldFallback) {
                    invokeNativeWindowPrint();
                    const fallbackResult: PrintResult = {
                        success: true,
                        format,
                        engine: 'browser-fallback'
                    };
                    dispatchWindowEvent('afterprint');
                    if (options.onPrintComplete) {
                        options.onPrintComplete(fallbackResult);
                    }
                    return;
                }

                dispatchWindowEvent('afterprint');
                if (!result.success && options.onPrintError) {
                    options.onPrintError(result);
                }
                if (options.onPrintComplete) {
                    options.onPrintComplete(result);
                }
            })
            .catch((err) => {
                const errResult: PrintResult = {
                    success: false,
                    format,
                    errorCode: 'PRINT_FAILED',
                    errorMessage: err instanceof Error ? err.message : String(err)
                };
                if (fallbackError) {
                    invokeNativeWindowPrint();
                }
                dispatchWindowEvent('afterprint');
                if (options.onPrintError) {
                    options.onPrintError(errResult);
                }
                if (options.onPrintComplete) {
                    options.onPrintComplete(errResult);
                }
            });
    };

    window.print = interceptedPrint;

    const uninstall = (): void => {
        if (!active) {
            return;
        }
        active = false;
        if (window.print === interceptedPrint && nativeWindowPrint && nativeWindowOwner === window) {
            window.print = nativeWindowPrint;
        }
        if (currentUninstall === uninstall) {
            currentUninstall = null;
            nativeWindowPrint = null;
            nativeWindowOwner = null;
        }
    };

    currentUninstall = uninstall;

    return {
        uninstall,
        isInstalled: (): boolean => active && window.print === interceptedPrint,
        printNative: invokeNativeWindowPrint
    };
}
