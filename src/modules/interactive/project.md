## Interactive module

Synchronous questions and durable choice prompts. Lives in `src/modules/interactive/`.

The container-side MCP tool `ask_user_question` writes a chat-sdk card to outbound.db and polls inbound.db for a `question_response` system message. The host side of this is split:

- **Inline in `src/delivery.ts`:** the `deliverMessage` path intercepts `content.type === 'ask_question'` messages and writes a row to `pending_questions`. Guarded by `hasTable(db, 'pending_questions')`.
- **This module:** registers a `ResponseHandler` that runs when a button-click arrives via the channel adapter's `onAction`. It looks up the `pending_questions` row, writes a `question_response` system message into the session's inbound.db, wakes the container.

The `pending_questions` table is in the core `001-initial.ts` migration — the module doesn't own the schema, just the behavior. Removing the module disables the button-click response path only; cards are still delivered.

`send_choice_prompt` writes a non-blocking `choice_prompt` outbound row. Delivery binds it to the originating agent group, session, messaging group, chat, and human in central `choice_interactions`. Buttons carry a short callback token and opaque option id. The response handler validates those bindings, atomically claims the one-shot answer, edits the card, writes a stable `choice-response-<token>` chat event, and wakes the session. Startup and host sweep reconcile claimed answers whose session event was not yet written.

`getAskQuestionRender` in `src/db/sessions.ts` resolves card render metadata for `chat-sdk-bridge.ts`. It reads both `pending_questions` and `pending_approvals` and degrades via `hasTable`. Stays in core.
