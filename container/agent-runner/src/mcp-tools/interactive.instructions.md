## Interactive prompts

The tools here solve three different problems: `ask_user_question` waits for a short synchronous decision; `send_choice_prompt` posts a durable choice and moves on; `send_card` displays structured content without collecting an answer.

### Asking a multiple-choice question (`ask_user_question`)

`mcp__nanoclaw__ask_user_question({ title, question, options?, rows?, layout?, multiple?, timeout? })` presents the user with a set of choices and **blocks your turn** until they answer or the timeout expires (default: 300 seconds). With `multiple: false` or omitted, returns the single chosen value. With `multiple: true`, renders checkbox-style toggles plus a Done button and returns selected values as a comma-separated string.

`options` can be plain strings or `{ label, selectedLabel?, value? }` objects:

- `label` — the button text shown before selection
- `selectedLabel` — the text shown on the button _after_ selection (useful for confirmations, e.g. `"✓ Confirmed"`)
- `value` — the string returned to you when that option is chosen (defaults to `label`)

Use this when you genuinely cannot proceed without a decision. For free-text input, send a normal message and wait for their reply — don't reach for this tool.

For flat `options`, `layout` may be `auto` (the backward-compatible default), `horizontal`, or `vertical`. `vertical` puts one option on each keyboard row. To control grouping exactly, pass `rows`, for example `rows: [[{ label: "A", value: "a" }], [{ label: "B", value: "b" }]]`.

### Durable choices (`send_choice_prompt`)

`mcp__nanoclaw__send_choice_prompt({ title, question, options?, rows?, layout?, interaction_id?, expires_in?, metadata? })` sends the keyboard and **returns immediately**. Use it for quizzes and any response that may arrive after this model turn ends. The default expiry is seven days; supported expiries range from 60 seconds to 30 days.

When the bound user answers, NanoClaw wakes this same session with a structured `<choice_response interaction_id="…" value="…" label="…" answered_at="…"><metadata>…</metadata></choice_response>` event. Grade or otherwise handle that event, persist progress, send feedback, and post the next durable prompt if appropriate. A prompt is one-shot. Never wait or poll after calling this tool.

Prefer explicit one-button rows for long Telegram answers. `interaction_id` and `metadata` are returned with the future answer and should contain correlation data, not secrets. Option values remain host-side; Telegram callback payloads contain only opaque short identifiers.

On a channel without callback buttons, NanoClaw sends a readable numbered list with instructions to reply using the choice label. That text reply is a normal new inbound message rather than a structured button callback.

### Structured cards (`send_card`)

`mcp__nanoclaw__send_card({ card, fallbackText? })` renders a structured card and **returns immediately** — it does not pause your turn or collect a response.

`card` supports: `title`, `description`, `children` (strings, objects with a `text` field, or the parts below), and top-level `actions`. Each action needs a non-empty `label` and a `url` that is a web link (http or https, like `https://example.com`), and renders as a link button. Other actions — including a placeholder such as `#` — are dropped before the card is sent, and the tool result tells you how many. `send_card` never renders callback buttons; use `ask_user_question` for an immediate blocking choice or `send_choice_prompt` for a durable one. `fallbackText` is the plain-text version used on channels that render cards as text.

For numbers, add parts to `children`: `{ type: 'Fields', children: [{ type: 'Field', props: { label: 'p95', value: '118 ms' } }] }` for a few key figures, `{ type: 'Table', props: { headers, rows, align?, caption? } }` for row data (one cell per header), `{ type: 'Chart', props: { title, chart } }` with `chart` either `{ type: 'pie', segments: [{ label, value }] }` or `{ type: 'bar' | 'line' | 'area', categories, series: [{ name, values }] }` (one value per category), `{ type: 'Divider' }`, and `{ type: 'Text', props: { content, style? } }` with `style` `plain`, `bold` or `muted`. A card holds at most 10 parts and 10 fields, one table (30 rows, 6 columns, 10,000 characters of text including its caption), two charts (titles and axis labels up to 50 characters, other labels up to 20, up to 20 categories and 12 series or slices, none repeated), text parts up to 2,500 characters, and 12,000 characters of text across its parts. A card with an invalid part is not sent, and the tool result says which child to fix. Where a chat platform can't draw a chart, it shows the values as a table; WhatsApp shows neither tables nor charts yet, and Mattermost shows no charts, so put those numbers in text there.

Use this for presenting information in a cleaner format than prose: summaries, options the user can read (but you're not waiting on), or results with link buttons.
