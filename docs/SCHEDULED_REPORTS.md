# Scheduled report sender

Orca 1.4.295 lacks a supported plugin entry point that can verify the automation responsible for a particular call. The sender in `src/worker/feishu/scheduledReport.ts` has no worker registration, so the plugin exposes no scheduled-report command or inbound trigger.

## Runtime evidence

- The version-matched authoring guide and generated types expose automation management to workers. The worker events and hooks carry no automation run identity.
- The installed runtime's `plugins.invokeCommand` dispatches the command ID and caller-supplied arguments. The worker receives a cancellation signal. Panel requests identify the frame. On this build, `orca plugin dev request` rejects an installed plugin, and `orca plugin request` is unknown.
- Orca bot tool grants identify the bot or session. An automation can continue the same bot chat used by other turns, so a session ID and a matching automation record do not prove which turn made a call.

A host integration needs to verify the current invocation as a local automation run and supply its automation ID and scheduled timestamp separately from the message body. The plugin would then read its own operator-managed policy at `fab:scheduled-reports:v1`, keyed by the verified automation ID. An entry pins the Bridge bot ID, Feishu app ID, region (`domain`), group chat ID and report time zone. Its mode is either `send` or `dry_run`. A dry-run entry also requires a future `expiresAt` in epoch milliseconds. The input contract is a single `markdown` string. The sender checks the current bot, SDK client and explicit group session binding. Dry run returns their configured identifiers and the report date without calling Feishu.

## Delivery and recovery

The sender derives a stable Feishu `uuid` from the automation ID and the scheduled timestamp's local calendar date. It records a pending attempt in Orca's plugin storage before calling the existing SDK client with a native Markdown post. A confirmed success returns Feishu's `message_id` and reports whether the receipt was saved. A repeat on that date returns the saved receipt. The sender rejects older dates after a newer period has started. A Feishu rejection returns its API code. A lost, incomplete or late result leaves the period pending and later calls return `delivery_unknown`. The sender issues no automatic retries for a reserved period. An operator must check delivery before any manual resend. Callers should also check delivery if a receipt was returned with `receiptSaved: false`. Feishu's UUID deduplication lasts one hour. The local ledger protects the period across worker restarts and assumes one active worker in the plugin namespace. [Feishu Send message API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)

## Installation boundary

The market install derives its key from the original publisher. Installing from a fork's Git URL derives a different key. The current host stores plugin data and the encrypted vault under the qualified key. Confirm a same-key replacement against the candidate host and prepare rollback before approving installation. A local-path install with an explicit legacy publisher is a candidate on this Orca build. Verify the planned key and plugin access before approval. Retain the exact original market artifact and source pin, and keep backup storage and the ciphertext vault local with their current file permissions. Verify replacement and rollback with one worker at a time. Uninstall removes plugin data and is unsuitable for a same-key rollback.

The existing market install was kept running. The installed worker matched the original artifact, and the bot connection and group session binding were checked read-only. The sender tests use synthetic policies, bindings and SDK responses. Activation and an installed automation dry run require the host invocation described above.
