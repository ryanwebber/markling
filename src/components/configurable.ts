/**
 * Component wiring contracts.
 *
 * Several components need a store (and sometimes more) before they can render.
 * That dependency used to be an untyped convention: a `configure()` method the
 * type system never checked was called, holding `#foo!: StoreController<...>`
 * fields whose `!` asserted away exactly the mistake most likely to happen.
 *
 * Two problems that caused:
 *   - Forgetting `configure()` produced a silent blank render, not an error.
 *   - `document.createElement("mk-app") as MkApp` let a caller pass anything, in
 *     any order, with no signature to check against.
 *
 * `Configurable<T>` makes the contract explicit and `create()` makes it
 * unavoidable — you cannot obtain a configured element without supplying its
 * dependencies.
 */

/** A component that must be handed dependencies before it renders. */
export interface Configurable<TDeps> {
  configure(deps: TDeps): void;
}

/**
 * Create a custom element and configure it in one step.
 *
 * The tag name is constrained to the registry, so a typo is a compile error
 * rather than an `HTMLUnknownElement` that silently never renders.
 */
export function create<
  K extends keyof HTMLElementTagNameMap,
  TDeps,
>(
  tag: K,
  deps: TDeps,
): HTMLElementTagNameMap[K] & Configurable<TDeps> {
  const element = document.createElement(tag) as HTMLElementTagNameMap[K] &
    Configurable<TDeps>;

  if (typeof element.configure !== "function") {
    // Almost always a missing side-effect import of the component module: the
    // tag stays unupgraded and renders nothing at all.
    throw new Error(
      `<${tag}> is not a configurable component — is its module imported?`,
    );
  }

  element.configure(deps);
  return element;
}
