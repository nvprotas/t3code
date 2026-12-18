import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { resolveSession } from "./adapter.ts";
import { nativeRef } from "./turn.ts";

it.effect("starts a dispatched thread without a native session and resumes its saved id", () =>
  Effect.gen(function* () {
    const thread = { nativeThreadRef: null, lastRunOrdinal: 1 };
    const first = yield* resolveSession(thread);
    assert.isFalse(first.resume);
    assert.isNotEmpty(first.sessionId);
    const next = yield* resolveSession({ ...thread, nativeThreadRef: nativeRef(first.sessionId) });
    assert.deepEqual(next, { sessionId: first.sessionId, resume: true });
  }),
);
