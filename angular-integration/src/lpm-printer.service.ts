import { Injectable, NgZone, Optional } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { MatSnackBar } from '@angular/material/snack-bar';
import { BehaviorSubject, Observable } from 'rxjs';
import { captureCurrentDocumentHtml, captureElementHtml } from './dom-snapshot';
import { isDesktopPrintAvailable, printerService } from './printer-service';
import {
    installWindowPrintInterceptor,
    invokeNativeWindowPrint,
    WindowPrintInterceptorHandle,
    WindowPrintInterceptorOptions
} from './window-print-interceptor';
import {
    LogaPrintTransportMode,
    PdfInput,
    PrintFormat,
    PrintHtmlOptions,
    PrintLabelPdfOptions,
    PrintPdfOptions,
    PrintResult,
    WorkstationPrinterState
} from './types';

export interface CurrentPagePrintOptions extends PrintHtmlOptions {
    /** Affiche une notification SnackBar en cas d'erreur d'impression (défaut : true) */
    notifyOnError?: boolean;
}

export interface ElementPrintOptions extends CurrentPagePrintOptions {
    title?: string;
}

/**
 * Service Angular injectable encapsulant `printerService` (cœur pur TypeScript)
 * pour toute l'application Swap Sacko.
 *
 * - Dans le lanceur bureau Electron (`lpm-desktop`) : impression silencieuse multi-formats.
 * - Hors Electron (Chrome / Edge / Safari / tablette) : repli transparent sur `window.print()`.
 */
@Injectable({
    providedIn: 'root'
})
export class LpmPrinterService {
    private static activeInstance: LpmPrinterService | null = null;

    private readonly stateSubject = new BehaviorSubject<WorkstationPrinterState | null>(null);
    private readonly transportModeSubject = new BehaviorSubject<LogaPrintTransportMode>(
        printerService.getTransportMode()
    );
    private readonly loadingSubject = new BehaviorSubject<boolean>(false);
    private readonly printingSubject = new BehaviorSubject<boolean>(false);
    private readonly errorSubject = new BehaviorSubject<string | null>(null);

    readonly state$: Observable<WorkstationPrinterState | null> = this.stateSubject.asObservable();
    readonly transportMode$: Observable<LogaPrintTransportMode> = this.transportModeSubject.asObservable();
    readonly loading$: Observable<boolean> = this.loadingSubject.asObservable();
    readonly isPrinting$: Observable<boolean> = this.printingSubject.asObservable();
    readonly error$: Observable<string | null> = this.errorSubject.asObservable();

    static getActiveInstance(): LpmPrinterService | null {
        return LpmPrinterService.activeInstance;
    }

    constructor(
        private readonly http: HttpClient,
        private readonly ngZone: NgZone,
        @Optional() private readonly snackBar?: MatSnackBar
    ) {
        LpmPrinterService.activeInstance = this;
        // Détecte automatiquement Electron OU l'agent local HTTP (Chrome / Edge sur 127.0.0.1:17022)
        void this.refreshState(false);
    }

    get isDesktop(): boolean {
        return this.transportModeSubject.value !== 'browser-fallback' || isDesktopPrintAvailable();
    }

    get transportMode(): LogaPrintTransportMode {
        return this.transportModeSubject.value;
    }

    get currentState(): WorkstationPrinterState | null {
        return this.stateSubject.value;
    }

    async refreshState(forceRefresh = false): Promise<WorkstationPrinterState | null> {
        this.runInZone(() => {
            this.loadingSubject.next(true);
            this.errorSubject.next(null);
        });
        try {
            const availability = await printerService.checkAvailability(forceRefresh);
            this.runInZone(() => {
                this.transportModeSubject.next(availability.mode);
            });
            if (!availability.available) {
                this.runInZone(() => {
                    this.stateSubject.next(null);
                });
                return null;
            }
            const state = await printerService.getWorkstationState(forceRefresh);
            this.runInZone(() => {
                this.stateSubject.next(state);
            });
            return state;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.runInZone(() => {
                this.errorSubject.next(message);
            });
            return null;
        } finally {
            this.runInZone(() => {
                this.loadingSubject.next(false);
            });
        }
    }

    async setOverride(format: PrintFormat, printerName: string | null): Promise<WorkstationPrinterState | null> {
        if (!this.isDesktop) {
            return null;
        }
        this.runInZone(() => {
            this.loadingSubject.next(true);
            this.errorSubject.next(null);
        });
        try {
            const nextState = await printerService.setWorkstationOverride(format, printerName);
            this.runInZone(() => {
                this.stateSubject.next(nextState);
            });
            return nextState;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.runInZone(() => {
                this.errorSubject.next(message);
            });
            return null;
        } finally {
            this.runInZone(() => {
                this.loadingSubject.next(false);
            });
        }
    }

    async resetOverrides(): Promise<WorkstationPrinterState | null> {
        if (!this.isDesktop) {
            return null;
        }
        this.runInZone(() => {
            this.loadingSubject.next(true);
            this.errorSubject.next(null);
        });
        try {
            const nextState = await printerService.resetWorkstationOverrides();
            this.runInZone(() => {
                this.stateSubject.next(nextState);
            });
            return nextState;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            this.runInZone(() => {
                this.errorSubject.next(message);
            });
            return null;
        } finally {
            this.runInZone(() => {
                this.loadingSubject.next(false);
            });
        }
    }

    async printTestPage(format: PrintFormat, printerNameOverride?: string): Promise<PrintResult> {
        return await this.runPrintTask(() => printerService.printTestPage(format, printerNameOverride), false);
    }

    async openDesktopServerSetup(): Promise<void> {
        await printerService.openDesktopServerSetup();
    }

    /**
     * Imprime la page Angular actuellement affichée (remplacement direct de `window.print()`).
     * - Dans Electron (`lpm-desktop`) : capture fidèle du DOM + styles `@media print` puis
     *   impression silencieuse sur l'imprimante résolue pour `format` (`A4` par défaut).
     * - Hors Electron : appel direct à `window.print()`.
     */
    async printCurrentPage(
        format: PrintFormat = 'A4',
        options?: CurrentPagePrintOptions
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        const allowMissingFallback = options?.fallbackToBrowserOnMissingPrinter ?? true;
        const allowErrorFallback = options?.fallbackToBrowserOnError ?? false;

        return await this.runPrintTask(async () => {
            const availability = await printerService.checkAvailability(false);
            this.runInZone(() => {
                this.transportModeSubject.next(availability.mode);
            });
            if (!availability.available) {
                return this.triggerNativeWindowPrint(format);
            }

            const nativeResult = await printerService.printCurrentPageNative(format, options);
            const result = nativeResult
                ? nativeResult
                : await printerService.printHtml(format, captureCurrentDocumentHtml(), {
                    ...options,
                    fallbackToBrowserOnMissingPrinter: false,
                    fallbackToBrowserOnError: false
                });

            if (
                !result.success &&
                ((result.errorCode === 'NO_PRINTER_FOR_FORMAT' && allowMissingFallback) ||
                    (result.errorCode !== 'NO_PRINTER_FOR_FORMAT' && allowErrorFallback))
            ) {
                return this.triggerNativeWindowPrint(format);
            }

            return result;
        }, notifyOnError);
    }

    /**
     * Imprime un élément DOM précis par son ID sans altérer le DOM Angular courant.
     */
    async printElementById(
        elementId: string,
        format: PrintFormat = 'A4',
        options?: ElementPrintOptions
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(async () => {
            const html = captureElementHtml(elementId, options?.title);
            if (!html) {
                return {
                    success: false,
                    format,
                    errorCode: 'INVALID_PAYLOAD',
                    errorMessage: `Zone d'impression introuvable (#${elementId}).`
                };
            }
            return await printerService.printHtml(format, html, options);
        }, notifyOnError);
    }

    async printHtml(
        format: PrintFormat,
        html: string,
        options?: CurrentPagePrintOptions
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printHtml(format, html, options), notifyOnError);
    }

    async printReceiptHtml(
        htmlOrPages: string | string[],
        options?: CurrentPagePrintOptions
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printReceiptHtml(htmlOrPages, options), notifyOnError);
    }

    async printA4Html(html: string, options?: CurrentPagePrintOptions): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printA4Html(html, options), notifyOnError);
    }

    async printPdf(
        format: PrintFormat,
        pdfInput: PdfInput,
        options?: PrintPdfOptions & { notifyOnError?: boolean }
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printPdf(format, pdfInput, options), notifyOnError);
    }

    async printA4Pdf(
        pdfInput: PdfInput,
        options?: PrintPdfOptions & { notifyOnError?: boolean }
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printA4Pdf(pdfInput, options), notifyOnError);
    }

    async printLabelPdf(
        pdfInput: PdfInput,
        options: PrintLabelPdfOptions & { notifyOnError?: boolean }
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(() => printerService.printLabelPdf(pdfInput, options), notifyOnError);
    }

    /**
     * Télécharge un PDF depuis le backend Spring Boot (en Blob avec JWT) puis l'imprime
     * silencieusement (SumatraPDF 1:1 / lp) dans Electron ou via iframe/onglet hors Electron.
     */
    async printPdfFromUrl(
        url: string,
        format: PrintFormat = 'A4',
        options?: PrintPdfOptions & { notifyOnError?: boolean }
    ): Promise<PrintResult> {
        const notifyOnError = options?.notifyOnError !== false;
        return await this.runPrintTask(async () => {
            try {
                const blob = await this.http.get(url, { responseType: 'blob' }).toPromise();
                if (!blob || blob.size === 0) {
                    return {
                        success: false,
                        format,
                        errorCode: 'INVALID_PAYLOAD',
                        errorMessage: 'Le document PDF retourné par le serveur est vide.'
                    };
                }
                return await printerService.printPdf(format, blob, {
                    scale: 'noscale',
                    ...options
                });
            } catch (err) {
                if (!this.isDesktop && typeof window !== 'undefined') {
                    // Repli sûr en navigateur si le endpoint PDF refuse XHR/CORS
                    window.open(url, '_blank', 'noopener');
                    return {
                        success: true,
                        format,
                        engine: 'browser-fallback'
                    };
                }
                return {
                    success: false,
                    format,
                    errorCode: 'PRINT_FAILED',
                    errorMessage: err instanceof Error
                        ? `Impossible de récupérer le PDF : ${err.message}`
                        : 'Impossible de récupérer le PDF depuis le serveur.'
                };
            }
        }, notifyOnError);
    }

    /**
     * Installe l'intercepteur global `window.print()` avec notifications d'erreur MatSnackBar.
     * Pratique sur un projet Angular existant pour rendre tous les `window.print()` silencieux
     * sans modifier chaque composant.
     */
    installWindowPrintInterceptor(
        options: WindowPrintInterceptorOptions = {}
    ): WindowPrintInterceptorHandle {
        return installWindowPrintInterceptor({
            ...options,
            onPrintError: (result) => {
                const message = result.errorMessage || 'Échec de l\'impression.';
                this.runInZone(() => {
                    this.errorSubject.next(message);
                    if (this.snackBar) {
                        this.snackBar.open(message, 'FERMER', {
                            duration: 5000,
                            horizontalPosition: 'center',
                            verticalPosition: 'top'
                        });
                    }
                });
                if (options.onPrintError) {
                    options.onPrintError(result);
                }
            }
        });
    }

    private triggerNativeWindowPrint(format: PrintFormat): PrintResult {
        const startedAt = Date.now();
        try {
            invokeNativeWindowPrint();
            return {
                success: true,
                format,
                engine: 'browser-fallback',
                durationMs: Date.now() - startedAt
            };
        } catch (err) {
            return {
                success: false,
                format,
                engine: 'browser-fallback',
                durationMs: Date.now() - startedAt,
                errorCode: 'PRINT_FAILED',
                errorMessage: err instanceof Error ? err.message : String(err)
            };
        }
    }

    private async runPrintTask(
        task: () => Promise<PrintResult>,
        notifyOnError: boolean
    ): Promise<PrintResult> {
        this.runInZone(() => {
            this.printingSubject.next(true);
            this.errorSubject.next(null);
        });
        try {
            const result = await task();
            if (!result.success) {
                const message = result.errorMessage || 'Échec de l\'impression.';
                this.runInZone(() => {
                    this.errorSubject.next(message);
                    if (notifyOnError && this.snackBar) {
                        this.snackBar.open(message, 'FERMER', {
                            duration: 5000,
                            horizontalPosition: 'center',
                            verticalPosition: 'top'
                        });
                    }
                });
            }
            return result;
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            const failed: PrintResult = {
                success: false,
                format: 'A4',
                errorCode: 'PRINT_FAILED',
                errorMessage: message
            };
            this.runInZone(() => {
                this.errorSubject.next(message);
                if (notifyOnError) {
                    this.snackBar.open(message, 'FERMER', 5000);
                }
            });
            return failed;
        } finally {
            this.runInZone(() => {
                this.printingSubject.next(false);
            });
        }
    }

    private runInZone(fn: () => void): void {
        if (NgZone.isInAngularZone()) {
            fn();
        } else {
            this.ngZone.run(fn);
        }
    }
}
