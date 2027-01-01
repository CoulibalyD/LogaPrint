/** Durées par étape (ms), écrites dans le journal pour savoir où passe le temps d'une impression. */
export type StepDurations = Record<string, number>;

/** Chronomètre à étapes : `mark('pdf')` attribue à `pdf` le temps écoulé depuis la marque précédente. */
export class StepTimer {
  private readonly startedAt: number;
  private lastAt: number;
  private readonly durations = new Map<string, number>();

  constructor(private readonly now: () => number = () => performance.now()) {
    this.startedAt = this.lastAt = now();
  }

  /** Une étape répétée (plusieurs souches) est cumulée. */
  mark(step: string): void {
    const at = this.now();
    this.durations.set(step, (this.durations.get(step) ?? 0) + (at - this.lastAt));
    this.lastAt = at;
  }

  totalMs(): number {
    return Math.round(this.now() - this.startedAt);
  }

  steps(): StepDurations {
    return Object.fromEntries([...this.durations].map(([step, ms]) => [step, Math.round(ms)]));
  }
}
