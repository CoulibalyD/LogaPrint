/** Un ticket n'attend la toute première lecture que ce temps-là ; elle continue en arrière-plan. */
const FIRST_WAIT_MS = 9_000;
/** Après un échec ou une lecture trop lente, les tickets suivants n'attendent presque plus. */
const WAIT_AFTER_FAILURE_MS = 2_000;
/** Après un échec, aucune nouvelle tentative pendant ce délai : les tickets partent tout de suite. */
const RETRY_DELAY_MS = 5 * 60 * 1000;
/** PowerShell peut être très lent au démarrage de Windows : on lui laisse le temps de finir. */
const QUERY_TIMEOUT_MS = 30_000;

/**
 * - `background` : relire, en répondant tout de suite avec la valeur connue
 * - `wait` : relire et attendre le résultat (la valeur connue ne suffit pas)
 * - `force` : relire maintenant, même juste après un échec (demande de l'utilisateur)
 */
export type LookupRefresh = 'background' | 'wait' | 'force';

/**
 * Garde en mémoire une lecture lente (PowerShell) pour qu'elle ne retarde pas les tickets :
 * une valeur ancienne sert tout de suite pendant sa relecture, et un échec n'est pas retenté
 * à chaque ticket. `query` doit rejeter en cas d'échec.
 */
export class SlowLookup<T> {
  private known: { value: T; at: number } | null = null;
  private inflight: Promise<void> | null = null;
  /** La dernière attente n'a rien donné : lecture ratée ou trop lente */
  private unreliable = false;
  private retryAt = 0;
  private lastId = 0;
  private appliedId = 0;

  constructor(
    private readonly query: (timeoutMs: number) => Promise<T>,
    private readonly options: {
      ttlMs: number;
      now?: () => number;
      firstWaitMs?: number;
      waitAfterFailureMs?: number;
    },
  ) {}

  peek(): T | undefined {
    return this.known?.value;
  }

  /** Retourne la valeur connue, ou `undefined` si aucune lecture n'a encore abouti. Ne rejette jamais. */
  async get(refresh?: LookupRefresh): Promise<T | undefined> {
    const firstWaitMs = this.options.firstWaitMs ?? FIRST_WAIT_MS;
    if (refresh === 'force') {
      await settleWithin(this.start(), firstWaitMs);
      return this.known?.value;
    }

    const isFresh = this.known !== null && this.now() - this.known.at < this.options.ttlMs;
    if (isFresh && !refresh) return this.known?.value;
    if (!this.inflight && this.now() < this.retryAt) return this.known?.value;

    const running = this.inflight ?? this.start();
    if (this.known && refresh !== 'wait') return this.known.value;
    const waitMs = this.unreliable
      ? (this.options.waitAfterFailureMs ?? WAIT_AFTER_FAILURE_MS)
      : firstWaitMs;
    if (!(await settleWithin(running, waitMs))) this.unreliable = true;
    return this.known?.value;
  }

  clear(): void {
    this.known = null;
    this.inflight = null;
    this.unreliable = false;
    this.retryAt = 0;
    // Les lectures encore en cours sont ignorées
    this.appliedId = ++this.lastId;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private start(): Promise<void> {
    const id = ++this.lastId;
    const run: Promise<void> = this.query(QUERY_TIMEOUT_MS)
      .then(
        (value) => {
          if (id < this.appliedId) return;
          this.appliedId = id;
          this.known = { value, at: this.now() };
          this.unreliable = false;
          this.retryAt = 0;
        },
        () => {
          if (id < this.appliedId) return;
          this.unreliable = true;
          this.retryAt = this.now() + RETRY_DELAY_MS;
        },
      )
      .finally(() => {
        if (this.inflight === run) this.inflight = null;
      });
    this.inflight = run;
    return run;
  }
}

/** Vrai si `promise` a répondu à temps. */
async function settleWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const settled = await Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms))),
  ]);
  clearTimeout(timer);
  return settled;
}
