# Deliver an Orca daily report to Feishu

On macOS, the Bridge worker watches one account-private inbox under `~/.feishu-agent-bridge/scheduled-report`. The worker checks pending files at startup and closes its watcher on shutdown. When a file is pending, the worker checks Orca's public local run history for up to ten minutes while the agent finishes. Existing inbound routes, rules and replies use the same worker.

## Configure the local inbox

Create `scheduled-report` and its `inbox` and `receipts` directories with mode `0700`, owned by the account that runs Orca. Use a regular `0600` file named `settings.json` and start or restart the installed worker once to pick up the inbox. All values below are synthetic. Use the existing Bridge configuration and group binding for the actual values. Leave Feishu secrets in Orca's existing plugin vault.

```json
{
  "automationId": "12345678-1234-1234-1234-123456789abc",
  "botId": "fixture-bot",
  "appId": "cli_0000000000000001",
  "chatId": "oc_fixture_group",
  "domain": "feishu",
  "timezone": "Asia/Shanghai",
  "scheduledTime": "22:15",
  "mode": "dry_run"
}
```

The daily path checks the planned time of the local `scheduled` chat run against `scheduledTime` in the specified time zone. Use 24-hour `HH:mm` and match the existing Orca schedule. Omit the field to keep the default of 22:00. The report date comes from the planned occurrence, so a delayed dispatch still uses its original date and time. Files must have been published between the run's dispatch and the captured result, and the run must be at most two hours old. For a one-time test, add `testAutomationId` for a different local chat automation and `testExpiresAt` as a future epoch timestamp in milliseconds. This entry admits a manual run and works only in `dry_run` mode. Remove these fields once the test receipt arrives.

## Publish from the existing automation

Use the publisher from the private local release folder. The only arguments are the command `publish` and the report date. Pipe the short, final Markdown through stdin after drafting and reading it back in the Home Chat workflow.

```sh
node "$HOME/.feishu-agent-bridge/scheduled-report-release/dist/publish-report.mjs" publish 2026-01-25 < summary.md
```

After the command succeeds, include its exact `FAB-REPORT-READY <digest>` line on its own in the automation's final reply. Keep the draft where it already belongs. The watcher requires the exact line in the authorized run's successful, untruncated `outputSnapshot` from `orca automations runs`. A file's date and the agent session alone cannot establish receipt by the scheduled automation. End the turn before checking the receipt so Orca can save the result.

```sh
node "$HOME/.feishu-agent-bridge/scheduled-report-release/dist/publish-report.mjs" receipt 2026-01-25 "$digest"
```

The receipt is private and records status, date and time. A dry run returns the configured bot, application and group identities. Live success returns the Feishu `message_id`; a same-period repeat returns the saved original ID. A rejected response returns an API code. A timeout or ambiguous response reserves the period and returns `delivery_unknown`, and a persistence error after success returns the received ID with `receiptSaved: false`. Confirm delivery before any manual resend. A receipt read before completion reports that it is pending.

The worker derives a stable Feishu `uuid` from the automation ID and the scheduled date. It writes a durable pending record before using the existing connected app's SDK. The ledger assumes one active worker in a namespace and rejects older periods after a newer one begins. Feishu deduplicates requests sharing a UUID for one hour. [Feishu Send message API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)

## Trust and maintenance

The publisher and worker use the effective macOS account, canonical paths and explicit owner and permission checks. Extended ACLs, symlinks and hard-linked payloads are rejected. Inputs accept only date and Markdown. Receipts exclude report text and secrets. Another authorized process running as the same macOS account can write the inbox and configuration, so the account remains the administrative trust boundary. An ordinary Feishu turn has no direct inbox or sender capability. A Bridge agent with unrestricted shell access on the same account can write a file, but delivery still requires its exact digest in the approved automation's own complete result. Isolate group agents under a restricted account or sandbox if those agents should not have ordinary access to the maintenance files.

To enable live sending, wait for the dry-run receipt, check the identities, drain pending inputs, remove the temporary automation fields, and atomically update the account-private config to `"mode": "send"`. A config edit invalidates an older pending file. Check the first live receipt in Orca and confirm its message in the group. This workflow uses the approved existing automation; the watcher creates no additional automations.

## One-time channel maintenance test

With explicit authorization from the local owner, create a private `0600` file named `maintenance-test-authorization.json` beside `settings.json`. Set `botId`, `appId`, `chatId`, and `domain` to the configured Feishu group identities. Include the bot's `botOpenId`, the exact single-line `text` authorized for this job, and an `expiresAt` timestamp in milliseconds. The worker checks the current bot and group binding before sending. Keep this file on the host.

Run the installed publisher with `maintenance-test` as its sole argument. Run it with `maintenance-receipt` to read the independent receipt. The worker consumes the authorization and reserves the job before sending one text message. A receipt remains reserved after a rejection, timeout, or restart. Use read-only verification for an uncertain result.

## One-time backfill for 2026-12-10

The authorized Pony operator can deliver the approved group Markdown on December 10 in Asia/Shanghai. Prepare the official redacted version from `01-Daily/2026-12-10.md` and confirm the target matches the existing Pony binding before arming the job. The digest covers the exact bytes of the private copy, including line endings. Use a new draft and authorization.

```sh
root="$HOME/.feishu-agent-bridge/scheduled-report"
publisher="$HOME/.feishu-agent-bridge/scheduled-report-release/dist/publish-report.mjs"
umask 077
install -m 600 "/absolute/path/to/approved-group-report.md" "$root/backfill-2026-12-10.md"
sha="$(node "$publisher" backfill-2026-12-10-digest)" || exit 1
expires="$(node -p 'Date.now() + 5 * 60_000')"
auth="$(mktemp "$root/.backfill-authorization.XXXXXX")" || exit 1
jq -e --arg sha "$sha" --argjson expires "$expires" \
  'select(.mode == "send" and .timezone == "Asia/Shanghai" and .scheduledTime == "19:15")
   | {automationId,botId,appId,domain,chatId,date:"2026-12-10",sha256:$sha,expiresAt:$expires}' \
  "$root/settings.json" > "$auth" && mv -n "$auth" "$root/backfill-2026-12-10-authorization.json"
```

When the installed worker is watching, explicitly queue the single job and read its result.

```sh
node "$publisher" backfill-2026-12-10
node "$publisher" backfill-2026-12-10-receipt
```

The authorization expires within 15 minutes. The worker checks the date, Markdown digest, automation ID and destination against the current settings. Pending trigger files from before watcher startup are ignored. To recover a stale trigger, check the receipt and move only `inbox/backfill-2026-12-10.json` out of the inbox before an authorized requeue.

Scheduled and one-time delivery share the automation's daily ledger and Feishu UUID. `sent` or `duplicate` records the Feishu message ID. After an explicit API `rejected` receipt, the operator can retry the same command while the authorization is valid. A pending ledger or `delivery_unknown` calls for a read-only destination check and preservation of the receipt. Let authorization expire or remove its date-specific file to disarm it. Keep the Markdown and receipts private.

## Install and roll back

The local package must declare the original `evanbiz08` publisher in its staged manifest so Orca derives `evanbiz08.feishu-agent-bridge`. This host refuses a direct move from its community catalog source to a local folder, even after the candidate has been reviewed. First verify the community rollback artifact and back up the plugin's private data directory with the encrypted vault intact. Stop the old worker, take a final byte-checked backup, and remove the old source through Orca before restoring the private directory under the same key and installing with the exact local fingerprint. Do this in a maintenance window with the inbox set to dry run. Verify the existing binding, configuration, vault, and WebSocket after installation. Never run two Bridge workers with the same credentials.

Rollback uses the verified original community source, `orca plugin install evanbiz08.feishu-agent-bridge --catalog community --environment local`. Confirm the original content hash and version before the source transition. Stop the active worker and preserve its data and report ledger. Restore the data under the same key before allowing the community worker to start. Keep the backup private and retain original permissions. A reinstall that leaves the original marketplace source in place keeps its storage, while uninstall removes it.
