# Proactive triggers: lifecycle

A `proactive_triggers` row moves through four states:

1. **pending** — the background dreamer extracted an open loop with a future
   `trigger_at`. Nothing is shown yet.
2. **ready** — a later dream cycle precomputed the wording
   (`precomputed_message`, via `TriggerStore.markReady`) and flipped the row to
   `ready`. The card still only appears once `trigger_at` has passed.
3. **sent** — the user tapped the card body; the message went into the chat.
4. **dismissed** — the user closed the card, or the row expired (below).

`TriggerStore.listDueReady(personaId)` returns `ready` rows with
`trigger_at <= now`, earliest first. `ChatScreen` shows at most one card at a
time (the earliest unresolved one) and walks to the next after the user
resolves it. Resolved ids are also held in a per-session set, so a failed
`markStatus` write cannot make the same card pop back.

## Delivering a card

Tapping the card body appends the displayed text (`precomputedMessage`, falling
back to `eventSummary` when null) to the active persona's chat as an `assistant`
message. `ChatScreen` awaits `MessageStore.append` before calling
`TriggerStore.markStatus` with `sent`. If the append fails, the trigger stays
`ready` and the user can retry. If only the status write fails, the message
still appears in chat and the card stays hidden for the rest of the session.

The message intentionally keeps the default `extracted = 0` so it participates
in a later dream. The extractor labels turns by role and treats proactive
messages like any other assistant turn. For example, “明天面试加油！” can
reinforce an existing memory graph entry about the user's interview.

## Returning to the foreground

`AppContext` installs a single `AppState` listener. On `active` it calls
`refreshState()` — through `refreshStateRef`, because the listener is created
once by the init effect and a direct capture would close over the first
render's `stores === null`. That re-reads the persona, the latest 50 messages,
valid facts and the persona list. The `messages` state change then re-runs
`ChatScreen`'s existing trigger effect, so a trigger that became due while the
app was backgrounded shows up on the next foreground return. No
trigger-specific refresh channel exists; the same path also picks up facts a
background dream wrote while paused.

`refreshState` only sets state — it never resets a scheduler or rebuilds a
store. The `active` handler runs after the mutex / auto-dream / foreground
drain / RSS sampler calls and needs no extra gate: its queries are read-only
and do not touch the engine.

## Expiry

Ready triggers older than seven days (`TRIGGER_EXPIRE_MS`) are auto-dismissed
by `TriggerStore.dismissExpired(personaId, expireMs)`, which runs inside
`ChatScreen.refreshTriggers` before `listDueReady`. The comparison is strictly
`trigger_at < now - expireMs`, so a trigger exactly seven days late is not yet
expired. The sweep is idempotent and cheap (an UPDATE matching zero rows writes
nothing), and it runs even when a card is currently on screen: a card that
just expired disappears, which is the intended behaviour — it should not
outrank today's event.

`listDueReady` itself stays a pure read; expiry is never implicit.

## `precomputed_kv_path` is reserved

The column exists in the schema (llm_project_spec §4.1④) but is **not
implemented**: nothing writes a KV snapshot path for a trigger, and nothing
reads one to answer instantly. `markReady` keeps its `kvPath` parameter at the
default `null`, and `memoryArchive` import is the only writer. Instant-KV
proactive replies were deferred (Milestone 3 downgrade); the column is kept so
a later batch can fill it without a migration.
