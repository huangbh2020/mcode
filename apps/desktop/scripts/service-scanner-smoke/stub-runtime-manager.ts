import type { RuntimeEvent } from "@contracts/runtime";

/** Configurable RuntimeManager stub: the smoke seeds `byProvider` with the
 *  fake CLI session binding before running the scanner. */
type Observer = (event: RuntimeEvent) => void;

export const stubState = {
  byProvider: new Map<string, string>(),
  running: [] as string[],
  observers: new Set<Observer>(),
};

export const runtimeManager = {
  findSessionIdByProviderId(sid: string): string | null {
    return stubState.byProvider.get(sid) ?? null;
  },
  runningSessionIds(): string[] {
    return [...stubState.running];
  },
  addObserver(fn: Observer): () => void {
    stubState.observers.add(fn);
    return () => {
      stubState.observers.delete(fn);
    };
  },
  emitObserved(event: RuntimeEvent): void {
    for (const fn of stubState.observers) fn(event);
  },
};
