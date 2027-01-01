import type { PgliteDatabase } from "drizzle-orm/pglite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { Db, Transaction } from "../shares/core.ts";

// Production builders are Effects; PGlite's are promises, so each one becomes an Effect when yielded.
export const asEffects = (value: object): unknown =>
  new Proxy(value, {
    get(target, key) {
      if (key === Symbol.iterator) {
        return () => Effect.promise(() => target as PromiseLike<unknown>)[Symbol.iterator]();
      }
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: Array<unknown>) => {
        const result: unknown = member.apply(target, args);
        return typeof result === "object" && result !== null ? asEffects(result) : result;
      };
    },
  });

// Resume only after COMMIT/ROLLBACK. A typed failure must also abort the transaction.
export function pgliteTransaction(db: PgliteDatabase): Transaction {
  return (run) =>
    Effect.callback((resume) => {
      let rollback: (() => void) | undefined;
      db.transaction(async (tx) => {
        const exit = await Effect.runPromiseExit(run(asEffects(tx) as Db));
        if (Exit.isFailure(exit)) {
          rollback = () => resume(exit);
          throw exit;
        }
        return exit;
      }).then(resume, (error) => (rollback ? rollback() : resume(Effect.die(error))));
    });
}
