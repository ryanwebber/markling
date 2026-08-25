/**
 * The command registry.
 *
 * Shortcuts, the toolbar, and the context menu all invoke the same verbs. Without
 * a registry each verb gets wired three times, drifts out of sync, and "what does
 * Cmd+F do here" stops having a single answer.
 *
 * A command is data: id, label, optional keybinding, an `enabled` predicate, and
 * a `run`. Registering once makes it available everywhere, and makes a
 * shortcuts-help sheet a matter of rendering the table.
 *
 * Deliberately has no DOM dependency — `run` receives a context object, so this is
 * testable in node and reusable from any surface.
 */

import type { Session } from "./session.ts";

/** Where a command should appear, beyond its keybinding. */
export type CommandSurface = "toolbar" | "sidebarContext" | "palette" | "menu";

export interface CommandContext<T = void> {
  /** Current state, read at invocation time rather than captured. */
  state: Session;
  /** Surface-specific payload — the right-clicked path, for instance. */
  target: T;
}

export interface Command<T = void> {
  id: string;
  label: string;
  /**
   * Keybinding in `mod+shift+key` form. `mod` is Cmd on macOS, Ctrl elsewhere,
   * so bindings don't have to be declared twice.
   */
  binding?: string;
  surfaces?: readonly CommandSurface[];
  /** Defaults to always enabled. */
  enabled?(ctx: CommandContext<T>): boolean;
  run(ctx: CommandContext<T>): void | Promise<void>;
}

export interface CommandRegistry {
  register(...commands: Command<never>[]): void;
  get(id: string): Command<never> | undefined;
  /** Every command, in registration order. */
  all(): readonly Command<never>[];
  /** Commands declaring the given surface, filtered by their `enabled`. */
  forSurface(surface: CommandSurface, target?: unknown): readonly Command<never>[];
  isEnabled(id: string, target?: unknown): boolean;
  /**
   * Run a command by id. Returns false when unknown or disabled, so callers can
   * distinguish "handled" from "not handled" — which is what lets a keydown
   * handler decide whether to preventDefault.
   */
  invoke(id: string, target?: unknown): boolean;
  /**
   * Handle a keystroke. Returns true if a command matched and ran, in which case
   * the caller should preventDefault.
   */
  handleKey(event: KeyStroke): boolean;
}

export interface RegistryDeps {
  /** Read current state. A function, not a snapshot, so commands see fresh state. */
  state(): Session;
}

/**
 * Normalize a binding or event into a canonical comparable string.
 *
 * Order is fixed (`mod+alt+shift+key`) and the key is lowercased, so
 * `Shift+Mod+O` and `mod+shift+o` describe the same binding.
 */
export function normalizeBinding(binding: string): string {
  const parts = binding.toLowerCase().split("+").map((p) => p.trim());
  const key = parts.pop() ?? "";
  return [
    parts.includes("mod") || parts.includes("cmd") || parts.includes("ctrl")
      ? "mod"
      : "",
    parts.includes("alt") ? "alt" : "",
    parts.includes("shift") ? "shift" : "",
    key,
  ]
    .filter(Boolean)
    .join("+");
}

/**
 * The parts of a keyboard event we need.
 *
 * A structural type rather than `KeyboardEvent`, so the registry has no DOM
 * dependency and key dispatch is testable in node. A real event satisfies it.
 */
export interface KeyStroke {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

/**
 * Shifted punctuation folded back onto the unshifted key it shares.
 *
 * "⌘ +" is not a keystroke a US keyboard can produce: the `+` glyph *is* ⇧=, so the
 * event arrives as `shiftKey` with `key: "+"`. Declaring the binding as `mod+shift+=`
 * would then be layout-specific — on a German layout `+` is unshifted, and on a numpad it
 * has its own key with no shift at all — so all three would need separate declarations to
 * mean one thing.
 *
 * Instead the binding is declared unshifted (`mod+=`) and the event is folded onto it,
 * which is also what browsers and editors do: ⌘= and ⌘+ both zoom in, and users reach for
 * whichever they think of as "plus". The shift is dropped along with the glyph, since it
 * was the shift that produced it.
 *
 * Deliberately limited to the zoom pair rather than a general shifted-punctuation table.
 * A broader map would make `mod+shift+/` and `mod+?` collide, and the registry would throw
 * on a conflict that isn't one.
 */
const SHIFTED_ALIASES: Readonly<Record<string, string>> = {
  "+": "=",
  _: "-",
};

/** The same canonical form, derived from a keystroke. */
export function bindingOfEvent(event: KeyStroke): string {
  const key = event.key.toLowerCase();
  const alias = SHIFTED_ALIASES[key];

  return [
    event.metaKey || event.ctrlKey ? "mod" : "",
    event.altKey ? "alt" : "",
    // An aliased key drops the shift: `+` already *encodes* it, so keeping both would
    // produce `mod+shift+=`, which no command declares.
    event.shiftKey && alias === undefined ? "shift" : "",
    alias ?? key,
  ]
    .filter(Boolean)
    .join("+");
}

export function createCommandRegistry(deps: RegistryDeps): CommandRegistry {
  const commands = new Map<string, Command<never>>();
  const byBinding = new Map<string, string>();

  function contextFor(target: unknown): CommandContext<never> {
    return { state: deps.state(), target: target as never };
  }

  const registry: CommandRegistry = {
    register(...incoming) {
      for (const command of incoming) {
        if (commands.has(command.id)) {
          // A duplicate id means two features silently fight over one verb.
          throw new Error(`duplicate command id: ${command.id}`);
        }
        commands.set(command.id, command);

        if (command.binding) {
          const normalized = normalizeBinding(command.binding);
          const existing = byBinding.get(normalized);
          if (existing) {
            throw new Error(
              `binding ${normalized} is already bound to ${existing}`,
            );
          }
          byBinding.set(normalized, command.id);
        }
      }
    },

    get(id) {
      return commands.get(id);
    },

    all() {
      return [...commands.values()];
    },

    forSurface(surface, target) {
      return [...commands.values()].filter(
        (c) =>
          c.surfaces?.includes(surface) &&
          (c.enabled?.(contextFor(target)) ?? true),
      );
    },

    isEnabled(id, target) {
      const command = commands.get(id);
      if (!command) return false;
      return command.enabled?.(contextFor(target)) ?? true;
    },

    invoke(id, target) {
      const command = commands.get(id);
      if (!command) return false;

      const ctx = contextFor(target);
      if (command.enabled?.(ctx) === false) return false;

      // Errors are reported but must not propagate: a failed command shouldn't
      // break the keydown handler for every subsequent keystroke.
      //
      // The try/catch is load-bearing alongside the .catch() — a synchronous
      // throw happens before `Promise.resolve` ever wraps the result, so the
      // rejection handler alone would miss it.
      try {
        void Promise.resolve(command.run(ctx)).catch((err) => {
          console.error(`[markling] command ${id} failed:`, err);
        });
      } catch (err) {
        console.error(`[markling] command ${id} failed:`, err);
      }
      return true;
    },

    handleKey(event) {
      const id = byBinding.get(bindingOfEvent(event));
      if (id === undefined) return false;
      return registry.invoke(id);
    },
  };

  return registry;
}
