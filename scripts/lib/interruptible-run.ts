// Ctrl+C in a live run. The run goes on in this process while the teardown works, so without this it could create something
// after the teardown has read the ledger, or write its own older copy of the ledger over the teardown's.
import { runTeardownOnly } from "./live-studio.ts";
import type { LedgerData, LedgerStore, TeardownResult } from "../../packages/deploy/src/provisioner/index.ts";

export interface InterruptibleRun {
  /** What the run reaches Cloudflare with: refuses everything once the run is interrupted. */
  cloudflareFetch: (request: Request) => Promise<Response>;
  /** The run's ledger: once the teardown has begun, what the run writes is dropped. */
  ledgerStore: LedgerStore;
  /** Stops the run's own requests, waits for the ones on their way, removes what the ledger lists, and says what it did. */
  interrupt: (log: (line: string) => void) => Promise<TeardownResult>;
  /**
   * For the end of the command. The stopped run fails at once, long before the teardown is done: after an interruption this
   * never settles, so that only the signal's handler ends the process, when it has finished and said how it went.
   */
  endOfInterruptedRun: () => Promise<void>;
}

/** After the last answer: time for the run to note the id in it, and for Cloudflare to list what it has just made. */
const SETTLE_MS = 2_000;

export function interruptibleRun(deps: {
  credentials: { token: string; accountId: string };
  cloudflareFetch: (request: Request) => Promise<Response>;
  ledgerStore: LedgerStore;
  sleep?: (ms: number) => Promise<void>;
}): InterruptibleRun {
  let interrupted = false;
  let tearingDown = false;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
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
        if (!tearingDown) deps.ledgerStore.write(data);
      },
    },
    async interrupt(log) {
      interrupted = true;
      if (onTheirWay.size > 0) {
        await Promise.all(onTheirWay);
        await sleep(SETTLE_MS);
      }
      tearingDown = true;
      // A create is in the ledger before it is sent, so one that was on its way is found by its name.
      const done = await runTeardownOnly({
        credentials: deps.credentials,
        cloudflareFetch: deps.cloudflareFetch,
        ledgerStore: deps.ledgerStore,
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      });
      log(`teardown: removed ${done.removed.length}, already gone ${done.alreadyGone.length}, not in the ledger ${done.unledgered.length}`);
      for (const { kind, name } of done.alreadyGone) log(`  was not there: ${kind} ${name}`);
      for (const { kind, name } of done.unledgered) log(`  left alone: ${kind} ${name}`);
      return done;
    },
    endOfInterruptedRun: () => (interrupted ? new Promise<void>(() => {}) : Promise.resolve()),
  };
}
