// Ctrl+C in a live run. The run goes on in this process while the teardown works, so without this it could create something
// after the teardown has read the ledger, or write its own older copy of the ledger over the teardown's.
import { runTeardownOnly } from "./live-studio.ts";
import type { LedgerData, LedgerStore, TeardownResult } from "../../packages/deploy/src/provisioner/index.ts";

export interface InterruptibleRun {
  /** What the run reaches Cloudflare with: refuses everything once the run is interrupted. */
  cloudflareFetch: (request: Request) => Promise<Response>;
  /** The run's ledger: what the run writes after the interruption is dropped. */
  ledgerStore: LedgerStore;
  /** Stops the run's own requests, waits for the ones on their way, then removes what the ledger lists. */
  interrupt: () => Promise<TeardownResult>;
  /** Waits for that teardown. The stopped run fails at once, and a process that ended then would leave the teardown half done. */
  teardownDone: () => Promise<void>;
}

export function interruptibleRun(deps: {
  credentials: { token: string; accountId: string };
  cloudflareFetch: (request: Request) => Promise<Response>;
  ledgerStore: LedgerStore;
  sleep?: (ms: number) => Promise<void>;
}): InterruptibleRun {
  let interrupted = false;
  let teardown: Promise<unknown> = Promise.resolve();
  const onTheirWay = new Set<Promise<unknown>>();
  return {
    cloudflareFetch: (request) => {
      if (interrupted) return Promise.reject(new Error("the run was interrupted: nothing more is sent to Cloudflare"));
      // Counted before it starts, so an interruption at any moment waits for it.
      const sent = Promise.resolve().then(() => deps.cloudflareFetch(request));
      const settled = sent.then(
        () => undefined,
        () => undefined,
      );
      onTheirWay.add(settled);
      void settled.then(() => onTheirWay.delete(settled));
      return sent;
    },
    ledgerStore: {
      read: () => deps.ledgerStore.read(),
      write: (data: LedgerData) => {
        if (!interrupted) deps.ledgerStore.write(data);
      },
    },
    interrupt() {
      interrupted = true;
      // A create is in the ledger before it is sent, so one that was on its way is found by its name.
      const removed = Promise.all(onTheirWay).then(() =>
        runTeardownOnly({
          credentials: deps.credentials,
          cloudflareFetch: deps.cloudflareFetch,
          ledgerStore: deps.ledgerStore,
          ...(deps.sleep ? { sleep: deps.sleep } : {}),
        }),
      );
      teardown = removed;
      return removed;
    },
    teardownDone: () =>
      teardown.then(
        () => undefined,
        () => undefined, // whoever called interrupt() reports it
      ),
  };
}
