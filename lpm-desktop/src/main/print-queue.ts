/**
 * File séquentielle FIFO pour les jobs d'impression.
 * Empêche deux clics rapides au comptoir (ex. encaissement + réimpression)
 * de créer une collision dans le spooler ou sur les fenêtres d'impression cachées.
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
