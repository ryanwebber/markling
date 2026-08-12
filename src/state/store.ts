/**
 * A minimal observable store.
 *
 * Deliberately not a library: the whole surface is get / update / subscribe, and
 * being able to read it in one sitting is worth more than features we don't use.
 *
 * Notifications coalesce into a microtask, so opening 20 files produces one
 * render pass rather than twenty.
 */

export type Updater<T> = (state: T) => T;
export type Listener<T> = (state: T) => void;

export class Store<T> {
  #state: T;
  #listeners = new Set<Listener<T>>();
  #flushQueued = false;

  constructor(initial: T) {
    this.#state = initial;
  }

  get state(): T {
    return this.#state;
  }

  /**
   * Apply an updater and schedule notification.
   *
   * The updater must return a new object rather than mutating — selectors rely
   * on reference comparison to skip re-renders.
   */
  update(updater: Updater<T>): T {
    const next = updater(this.#state);
    if (next === this.#state) return next;
    this.#state = next;
    this.#scheduleFlush();
    return next;
  }

  subscribe(listener: Listener<T>): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #scheduleFlush(): void {
    if (this.#flushQueued) return;
    this.#flushQueued = true;
    queueMicrotask(() => {
      this.#flushQueued = false;
      const snapshot = this.#state;
      // Copy: a listener may unsubscribe (or subscribe) during iteration.
      for (const listener of [...this.#listeners]) listener(snapshot);
    });
  }
}

export function createStore<T>(initial: T): Store<T> {
  return new Store(initial);
}
