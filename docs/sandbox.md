# Lantern Rental contact sandbox

Run from the repository root with Bun and a local disk. Keep the data directory outside the checkout and private to the service account.

```sh
umask 077
bun install --frozen-lockfile
export SNG_PORT=3000
bun run sandbox init "$HOME/.local/share/lantern"
bun run sandbox serve "$HOME/.local/share/lantern"
```

Open one of the three sign-in links printed by init. Each link carries a kernel credential in its fragment. The app keeps it in local storage so new tabs stay signed in. Use Sign out to remove it from this browser. The private data directory holds these credentials and local signing devices for the invented staff. The server holds the staff signing keys. A leaked sign-in token can approve held actions. Use only invented people and transactions in this sandbox.

To rotate one link, run `bun run sandbox links <directory> --rotate crew` (or `owner` or `relief`). To print current links again, use `bun run sandbox links <directory>`. Serving does not print credentials to the journal.

The listener binds IPv4 loopback. For another machine, forward the port over SSH (`ssh -L 3000:localhost:3000 your-machine`) and use the localhost links. Alternatively use a trusted TLS reverse proxy restricted to your private network. Set `SNG_SANDBOX_ORIGIN` to the exact public HTTPS origin for both the CLI and service. Preserve its Host header at the proxy. The CLI and checkout provider use this origin for links. Serve one instance per directory.

## Work the desk

A new persona arrives immediately, then every fifteen minutes. Set `SNG_SANDBOX_PACE_MS` before serving to change the interval. **Start a persona now** adds one on demand. All 100 repeat in a mixed order with distinct conversations. After downtime the driver resumes outstanding turns and admits one due arrival. It does not replay the entire missed interval.

**Decision inbox** lists handovers, held actions and quality holds. Take over an unclaimed conversation, write a reply and review its held preview in the inbox. **Approve and send** signs the displayed action as the person who wrote it. Hand back to the worker or resolve when finished.

**Customer chat** uses the invented name as the sender. Reuse the name to continue a conversation. In a taken conversation, create a payment request, then include `{checkout}` in a reply. Approve the preview and open the link from the customer transcript. Pay or decline on the simulated provider page. Only the sandbox connector reports the outcome. No money moves outside this space.

**Playbook** saves versioned revisions. **Scoreboard** counts today's arrivals, their first response and outcomes, with handovers and hold activations recorded today (UTC). Persona verdicts use the rehearsal scorer through the first resolution or escalation. The owner can reset the space from inbox settings. Reset rotates all credentials and local signing devices. Print new staff links using the links command.

## Worker and grading

The default worker is the rehearsal script. It runs offline. Leave `SNG_CONTACT_WORKER` unset for that mode. Use the service's existing Claude worker settings to opt in to recorded calls and a daily cap. Explicitly setting the worker to off leaves deadline routing active. The sandbox runs the rule grader. Model grading is disabled by default, so rule-only samples do not engage automatic quality holds. See [service configuration](deploy.md).

## systemd user service

Save as `~/.config/systemd/user/lantern.service`. Adjust the checkout and Bun executable paths for the machine. Initialize the directory before starting the service.

```ini
[Unit]
Description=Lantern Rental contact sandbox

[Service]
WorkingDirectory=%h/src/singularity-next-gen
ExecStart=%h/.bun/bin/bun run sandbox serve %h/.local/share/lantern
Environment=SNG_PORT=3000
Environment=SNG_SANDBOX_PACE_MS=900000
UMask=0077
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

Run `systemctl --user daemon-reload` and `systemctl --user enable --now lantern.service`. Enable lingering for the service account if it must run after logout. Stop the service before copying the data directory for a backup.

## Verify

```sh
bun test ./examples/event-services/sandbox/sandbox.test.ts
bun run verify
bun run acceptance
```

The accelerated HTTP test compares real persona runs with rehearsal verdicts, restarts the service, claims a handover, sends a signed checkout reply, and checks payment settlement and credential rotation.
