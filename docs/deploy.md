# Run a space on your machine

Use Bun and a local disk that supports SQLite locking. Run these commands from a recursive checkout on `your-machine` as
the account that will own the data.

```sh
umask 077
bun install --frozen-lockfile
export SNG_INSTALL="$PWD/install"
export SNG_DATA_DIR="$PWD/data/team"
export SNG_PORT=3000 SNG_BIND=localhost
(cd deploy && bun install --frozen-lockfile && bun alchemy.run.ts)
bun "$SNG_INSTALL/service.js" init "$SNG_DATA_DIR"
bun "$SNG_INSTALL/service.js" bootstrap "$SNG_DATA_DIR" owner
```

Choose installation and data directories outside the checkout for a permanent deployment. Alchemy installs the bundle,
`service.env` and a systemd user unit. It creates the data folder and retains it on removal. Deployment state lives in
`$SNG_INSTALL/.alchemy`. Keep a trusted offline copy of `identity.db` after initialization. It records which space
belongs here.

## Serve and connect

```sh
mkdir -p "$HOME/.config/systemd/user"
ln -sf "$SNG_INSTALL/singularity.service" "$HOME/.config/systemd/user/team.service"
systemctl --user daemon-reload
systemctl --user enable --now team.service
```

The unit restarts the service on failure. On SIGTERM the listener drains active requests and closes SQLite. To start at
boot without a login, enable lingering for the service account. For a foreground run, use
`bun --env-file="$SNG_INSTALL/service.env" "$SNG_INSTALL/service.js" serve`.

Each space is served by one service process and one listening port. Each has its own database lock and accepts
credentials from its own space. A crash takes down only that listener. Other processes, such as the command line, may
write to the same space while the service runs: each write waits briefly for the lock, and a command that still cannot
write is refused with `space_busy` and nothing written, so it is safe to resend with the same id. There is no queue:
while another process writes continuously, most command-line calls may be refused this way, so resend them or run them
when the space is quieter. For another space, choose separate install and data directories, a different port and a
distinct unit name.

The listener binds to localhost. From a workstation on the private network, run
`ssh -N -L 3000:localhost:3000 your-machine` and connect to `http://localhost:3000`. Restrict SSH access to trusted
users on that network. A credential-free `GET /health` returns 204 with an empty body. The service delivers pending
approval notifications to standard output with their event type and sequence. The subscription resumes at the last
acknowledged sequence after a restart. Consumers can deduplicate by sequence within the space.

## Contact worker setup

Register the desk holder as an agent. The person configuring Contact delegates `contact.conversation`,
`context.boot`, `page.read`, `contact.reply`, `contact.escalate` and any granted task alternatives to the agent.
Activate the seat, set its uncovered policy to `refuse` and sign a current mandate for the configured intent.
The service reads the conversation and playbook as this agent acting for that person. Configure and staff the
handover role and delegate `contact.queue` and `contact.escalate` to the separate `contact-deadline` connector.

The worker is off by default. To enable it, set these variables in the service environment and restart.

| Variable | Value |
|---|---|
| `SNG_CONTACT_WORKER` | `claude` to enable, `off` to disable |
| `SNG_CONTACT_WORKER_KEY_FILE` | Private file containing the API key, readable by the service account |
| `SNG_CONTACT_WORKER_DAILY_CAP` | Required positive integer, maximum network attempts per UTC day |
| `SNG_CONTACT_WORKER_RECORDINGS` | Private writable directory dedicated to this space's contact worker |
| `SNG_CONTACT_WORKER_MODEL` | Defaults to `claude-haiku-5-5` |
| `SNG_CONTACT_WORKER_EFFORT` | `low` (default), `medium`, `high`, `xhigh` or `max` |

Live calls cost money. One turn can take several calls, and retries spend call slots. The cap limits attempts,
while the bill depends on the model and token usage. The service reserves each slot on disk before contacting the
provider. Keep each UTC day's directory across restarts. It contains the call slots, fence boundaries and request
and response recordings for audit and replay. Treat these files as customer transcripts. Restrict access, set a
retention period and protect backups. After a day ends, the service logs aggregate attempts and recorded token use.

With the worker off, an unusable configuration or an exhausted cap, the service warns once per UTC day and the
deadline sweep routes outstanding conversations to people. Channels, grading and the deadline run independently.
After a crash during a claimed turn, the sweep also handles any customer still awaiting action.

## Contact grader setup

Before activating a contact task, register `contact-grader` as a connector. From the person who configured
Contact, delegate exactly `contact.samples`, `contact.grade` and `page.read` to it. Set
`SNG_CONTACT_GRADER_RECORDINGS` to a private writable directory and supply `ANTHROPIC_API_KEY` in the service
environment. Run the service with an explicit daily cap, for example:

```sh
bun --env-file="$SNG_INSTALL/service.env" "$SNG_INSTALL/service.js" serve "$SNG_DATA_DIR" --record --max-calls 20
```

Use the same arguments in the service unit. New model calls cost money. The cap counts attempts per UTC day
and persists across restarts in the recordings directory. Monitor the service log for live tasks without a working
grader and check `judged` and `ruleOnly` in `contact.report`.

## Credentials

Use the local CLI under the space owner's operating system account. Local file access grants administrative access.
Issue one credential per caller.

```sh
export SNG_SPACE="$SNG_DATA_DIR/space.db"
export SNG_ACTOR='{"id":"owner","kind":"person"}'
bun run sng --json credential.issue '{"id":"issue-session","intent":null,"expects":{},"input":{"id":"session","identity":"owner"}}'
```

Save the returned token in the caller's secret store. Supply it as a bearer token when posting JSON to an operation. For
example, with the token in `SNG_TOKEN`:

```sh
curl --fail -H "Authorization: Bearer $SNG_TOKEN" -d '{}' http://localhost:3000/kernel.verifyLog
```

Use `credential.revoke` with the session id to revoke access. See the [interface guide](../packages/interface/README.md)
for delegation, expiry and credential scope.

## Backup and restore

```sh
bun "$SNG_INSTALL/service.js" backup "$SNG_DATA_DIR" "$PWD/backup-1"
```

Use a new backup directory each time. SQLite takes a consistent snapshot while writers continue. Store the snapshot and
its sha256 manifest in trusted storage. Protect them like the live space. The manifest detects corruption. Its
authenticity depends on who can write to the backup store.

Stop the service and all other clients that open the database file directly. With the original identity file in the data
directory, run:

```sh
bun "$SNG_INSTALL/service.js" restore "$SNG_DATA_DIR" "$PWD/backup-1"
```

Restore checks a staged copy against the manifest, the saved identity and the kernel's event hash chain before renaming
it into place. It also checks the identity of an existing target. Restart the service and call `kernel.verifyLog`.
Restore rolls back credentials and revocations to the snapshot as well. Review and revoke any sessions that should no
longer work before reconnecting clients.

## Upgrades

Take a backup and retain the previous service bundle. Stop the service, check out the release, update submodules and run
`bun install --frozen-lockfile`. Deploy again with the same `SNG_INSTALL`, then restart with the same data directory.
Check health and make an authenticated read. If an upgrade fails, stop it and restore the previous bundle and matching
backup before restarting.

Run the local deployment proof from a recursive checkout:

```sh
bun install
bun run verify
bash scripts/deploy-check.sh
```

The last command uses a temporary installation, an operating-system-assigned port and local Alchemy state. It checks
credential refusals, subscription delivery and the restored log while excluding a write that was in progress at backup
time.

## WhatsApp Cloud API

Create a Meta business portfolio and WhatsApp business account, add a payment method, register a connected business
phone number, and add the WhatsApp use case to a Meta app. Grant the system user access to the business assets.
Use `whatsapp_business_management` for account setup and `whatsapp_business_messaging` to send messages.

Store four single-value files outside the repository, readable only by the service account. Set these variables in
the service environment to their absolute paths, then restart the service after setup or rotation.

| Variable | File contents |
|---|---|
| SNG_WHATSAPP_APP_SECRET_FILE | Meta app secret |
| SNG_WHATSAPP_VERIFY_TOKEN_FILE | A random token also entered during webhook verification |
| SNG_WHATSAPP_ACCESS_TOKEN_FILE | System-user access token |
| SNG_WHATSAPP_PHONE_NUMBER_ID_FILE | Registered Graph phone number ID |

Configure the contact policy, worker mandate, handover role and deadline connector as described in the
[contact specification](spec/contact-center.md). Register `whatsapp` with kind `connector`. The person who
configured Contact grants it exactly `party.create`, `conversation.open`, `contact.receive` and `contact.delivery`.
Revoking this delegation stops the channel. People must handle its customers until service is restored:
conversations already received stay in the contact queue and can be taken over as usual. New messages are not
recorded; Meta holds and retries them for up to 7 days, so answer urgent customers in the WhatsApp Business app or by
phone. Released replies stay pending and are sent when the delegation is restored if the customer's last message is
less than 24 hours old; otherwise the conversation goes to a person.
The service reports the outage at startup or detection and daily while it persists.
Expose GET and POST on `/connectors/whatsapp/webhook` through a public HTTPS reverse proxy with a trusted certificate.
Keep other operations private. Disable request body, header and query-string logging at the proxy.
Use that URL as the callback, verify it and subscribe the app to the business account's `messages` field.

Free-form text is sent during the 24 hours after the latest customer message. A closed window, unsupported message
or failed send goes to the handover role through the deadline sweep. Staff that role and offer a clear way to reach
a person, as required by Meta's business messaging policy. Arrange a permitted follow-up channel when the window is
closed. Templates are outside this connector's scope. Before enabling traffic, test inbound, reply, delivery receipt
and human follow-up on the registered account and check opt-in, billing and current Meta terms.

## Recurrente hosted checkouts

Start in a Recurrente Sandbox. Mount three files readable by the service user, restrict their permissions and supply
their paths in the service environment. Restart the service after changing them.

| Environment variable | File contents |
| --- | --- |
| SNG_RECURRENTE_BASE_URL_FILE | `https://app.recurrente.com/api` |
| SNG_RECURRENTE_SECRET_KEY_FILE | The Sandbox API secret key |
| SNG_RECURRENTE_WEBHOOK_SECRET_FILE | The endpoint-specific Svix signing secret, including `whsec_` |

1. As the owner, set the space currency (GTQ or USD) with `currency.set` under the accounting intent. Open a cash
   account named `clearing:recurrente`. Open and fund the customer's receivable with the invoiced amount.
2. Register identity `recurrente` with kind `connector`. The currency-setting principal grants exactly
   `payment.startcheckout`, `payment.link`, `payment.reviewcheckout` and `payment.receive`. Keep the accounting intent
   active. The driver reads the configured identity from the space and rechecks delegation for each operation.
3. Register the public HTTPS endpoint `/connectors/recurrente/webhook` in that Sandbox's webhook dashboard. Select
   `intent.succeeded` and `intent.failed`. Forward POST bodies and Svix headers unchanged. Synchronize the server clock.
4. Open a `payment.request` at or above Recurrente’s minimum (GTQ 5 or USD 1). Read its URL from `erp.openrequests`.
   Use Recurrente's test cards **only in its Sandbox** to exercise a success and a decline. Confirm the success posts
   one clearing movement, a replay posts none, and an excess or foreign-currency payment appears in the owner task list.
   Confirm the contact worker sends the recorded URL only under its reply mandate. Treat links and backups as customer data.
5. After the Sandbox check, configure the live account's own credentials and webhook registration. Verify the live
   endpoint signing secret and the opening ledger balances before enabling customer traffic.

The rental example authorizes one reply to the deposit inquiry. The worker submits `{checkout}` in the reply.
Contact resolves the conversation's customer and requires exactly one open payment request with a checkout URL.
The deposit worker needs no payment query. The steward sets the 1,200-minor-unit deposit on the request.

Checkout creation responses of 401 or 403 produce one credential warning per continuous outage. Check the configured
key and its access. The connector retries these responses, 409, 429 and transient outages with a 1.25-second delay
that doubles to a maximum of five minutes. Credential errors route requests for review only after their 24-hour
window expires. Other 4xx checkout errors immediately route the open request to the owner.

A restart reuses the recorded link. Before the link is recorded, the connector retries the original checkout body
and request id within the provider's 24-hour idempotency window. If that window expires with the outcome unknown,
the owner receives a reconciliation task. Look up the checkout in the provider dashboard before arranging a new
request. Service warnings contain no provider response bodies, customer URLs or credentials. If intake returns 503,
restore the connector delegation, intent and API access, then replay the delivery from the provider dashboard.

## Instagram direct messages

Create a Business app in the Meta App Dashboard, add Instagram and select **API setup with Instagram Login**.
Use the business's own professional account (business or creator). Add it under App Roles, configure the OAuth redirect
and deauthorization callback, and supply a data-deletion callback or an instructions URL in the dashboard. Describe how
customers request deletion in the privacy policy. Enable message access for the account. Request
`instagram_business_basic` and `instagram_business_manage_messages`. Exchange the authorization code server-side for
a short-lived Instagram User token, then exchange it for a long-lived token with `ig_exchange_token`.

Configure Contact and staff the handover role as described above. Register `instagram` with kind `connector`.
The person who configured Contact grants exactly `party.create`, `conversation.open`, `contact.receive`,
`contact.delivery`, `contact.observe` and `contact.update`. Set the following environment variables to absolute
paths outside the repository, restrict the files to the service account and restart the service.

| Variable | File contents |
|---|---|
| SNG_INSTAGRAM_APP_SECRET_FILE | The app secret used to sign webhook deliveries |
| SNG_INSTAGRAM_VERIFY_TOKEN_FILE | A random verification token matching the callback configuration |
| SNG_INSTAGRAM_ACCOUNT_ID_FILE | Numeric professional account ID |
| SNG_INSTAGRAM_ACCESS_TOKEN_FILE | JSON with string `token` and numeric `issuedAt` and `expiresAt` in Unix milliseconds |

Provision the token file with mode 0600 in a private directory writable by the service. The service checks at startup
and hourly. It refreshes an unexpired token at least 24 hours old with at most ten days remaining and replaces the
file atomically. On a refresh warning, restore access before expiry. For an expired token, authorize again, replace
the file and restart. Keep tokens, query strings, headers and message bodies out of service and proxy logs.

Expose GET and POST on `/connectors/instagram/webhook` over public HTTPS. Verify the callback in the dashboard,
subscribe to messages (including echoes and deletions), message edits, message reactions and seen receipts, and
subscribe the account via `POST graph.instagram.com/v27.0/<IG_ID>/subscribed_apps` with the corresponding
`subscribed_fields` (`messages`, `message_edit` where available, `message_reactions`, `messaging_seen`).
Set the app Live. Monitor webhook failures and subscription status. During an outage staff the Instagram inbox and
restore the subscription if Meta disables it.

Worker replies use the 24-hour window. Manual replies from 24 hours until seven days carry the Human Agent tag.
Confirm feature access and tag acceptance on the deployed app. After seven days the customer must write first.
Click-to-Direct ad extensions are ignored. Staff should review undelivered replies and choose a permitted follow-up.

Three live checks remain **unverified**:

1. With Standard Access, can a customer with no app role exchange messages and trigger webhooks? If access fails,
   determine which Advanced Access permissions, Business Verification and App Review Meta requires.
2. Does a reply typed in the Instagram app produce an echo on the configured account? Verify it appears once in the
   transcript and stops worker replies before enabling automation alongside the native inbox.
3. Compare a signed event's `entry[].messaging[].timestamp` to the send time. The window uses Unix milliseconds
   and converts Unix seconds. Research in #138 shows an integer without specifying its unit. Confirm the unit on
   the deployed subscription.
