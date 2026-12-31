/**
 * File séquentielle FIFO pour les jobs d'impression.
 * Empêche deux clics rapides sur une même imprimante de créer une collision
 * dans le spooler ou sur les fenêtres d'impression cachées.
 */
export class SequentialPrintQueue {
  private tail: Promise<unknown> = Promise.resolve();

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

/**
 * File FIFO indépendante PAR IMPRIMANTE.
 * - Deux jobs ciblant la même imprimante restent strictement séquentiels (FIFO).
 * - Un gros document A4 lent (ou en timeout) ne bloque plus un ticket thermique 80 mm
 *   envoyé sur une autre imprimante USB.
 */
export class PerPrinterPrintQueue {
  private readonly queues = new Map<string, SequentialPrintQueue>();
  private readonly pendingCounts = new Map<string, number>();

  enqueueFor<T>(printerKey: string, task: () => Promise<T>): Promise<T> {
    const key = printerKey.trim().toLowerCase() || '__default__';
    let queue = this.queues.get(key);
    if (!queue) {
      queue = new SequentialPrintQueue();
      this.queues.set(key, queue);
    }

    this.pendingCounts.set(key, (this.pendingCounts.get(key) ?? 0) + 1);

    return queue.enqueue(async () => {
      try {
        return await task();
      } finally {
        const remaining = (this.pendingCounts.get(key) ?? 1) - 1;
        if (remaining <= 0) {
          this.pendingCounts.delete(key);
          this.queues.delete(key);
        } else {
          this.pendingCounts.set(key, remaining);
        }
      }
    });
  }

  getActiveQueueCount(): number {
    return this.queues.size;
  }
}
