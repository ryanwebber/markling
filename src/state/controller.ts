/**
 * Bridges `Store` to Lit's reactive lifecycle.
 *
 * A component declares its dependency as a *selector*, and only re-renders when
 * that slice actually changes — so document text arriving doesn't re-render the
 * sidebar. Subscribes on connect, unsubscribes on disconnect, which means no
 * leaked listeners when the tree churns.
 */

import type { ReactiveController, ReactiveControllerHost } from "lit";

import type { Store } from "./store.ts";

export type Selector<T, S> = (state: T) => S;
export type Equality<S> = (a: S, b: S) => boolean;

/** Reference equality — correct given the store only ever produces new objects. */
const strictEquals = <S>(a: S, b: S): boolean => a === b;

/**
 * Shallow array equality, for selectors that build a fresh array each call
 * (`visibleRows`, filtered lists). Without this such a selector reports a change
 * on every notification, defeating the point.
 */
export function arrayEquals<E>(a: readonly E[], b: readonly E[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class StoreController<T, S> implements ReactiveController {
  #host: ReactiveControllerHost;
  #store: Store<T>;
  #select: Selector<T, S>;
  #equals: Equality<S>;
  #value: S;
  #unsubscribe?: () => void;

  constructor(
    host: ReactiveControllerHost,
    store: Store<T>,
    select: Selector<T, S>,
    equals: Equality<S> = strictEquals,
  ) {
    this.#host = host;
    this.#store = store;
    this.#select = select;
    this.#equals = equals;
    this.#value = select(store.state);
    host.addController(this);
  }

  get value(): S {
    return this.#value;
  }

  hostConnected(): void {
    // Re-select on connect: state may have moved while disconnected.
    this.#value = this.#select(this.#store.state);
    this.#unsubscribe = this.#store.subscribe((state) => {
      const next = this.#select(state);
      if (this.#equals(next, this.#value)) return;
      this.#value = next;
      this.#host.requestUpdate();
    });
  }

  hostDisconnected(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
  }
}
