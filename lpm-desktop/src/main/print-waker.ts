import type { AppLogger } from './logger';
import { StepTimer } from './step-timer';

/** En dessous, LogaPrint est encore « chaud » : le ticket suivant sort déjà en ~0,6 s. */
const WAKE_IDLE_THRESHOLD_MS = 30_000;

export type WakeStatus = 'started' | 'running' | 'not-needed';

/**
 * Réveille LogaPrint quand un ticket s'affiche à l'écran, avant le clic sur « Imprimer ».
 * Après une pause, l'ordinateur a mis LogaPrint en sommeil et le premier ticket attend 2 à 3 s.
 */
export class PrintWaker {
  private lastActivityAt = Number.NEGATIVE_INFINITY;
  private running = false;

  constructor(
    private readonly deps: {
      /** Prépare une impression à blanc. Ne doit JAMAIS envoyer quoi que ce soit à l'imprimante. */
      wake: (timer: StepTimer) => Promise<void>;
      logger?: Pick<AppLogger, 'info' | 'warn'>;
      now?: () => number;
    },
  ) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** À appeler à chaque impression : elle réveille LogaPrint autant qu'un réveil anticipé. */
  noteActivity(): void {
    this.lastActivityAt = this.now();
  }

  /** Répond tout de suite ; le réveil continue en arrière-plan et ne lève jamais d'erreur. */
  request(): WakeStatus {
    if (this.running) return 'running';
    if (this.now() - this.lastActivityAt < WAKE_IDLE_THRESHOLD_MS) return 'not-needed';
    this.running = true;
    void this.run();
    return 'started';
  }

  private async run(): Promise<void> {
    const timer = new StepTimer();
    try {
      await this.deps.wake(timer);
      this.noteActivity();
      this.deps.logger?.info('Réveil avant impression', { totalMs: timer.totalMs(), steps: timer.steps() });
    } catch (err) {
      this.deps.logger?.warn('Réveil avant impression échoué', {
        totalMs: timer.totalMs(),
        steps: timer.steps(),
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.running = false;
    }
  }
}
