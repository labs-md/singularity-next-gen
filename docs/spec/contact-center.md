# Specification: the contact center

Status: accepted for the first build. It builds on the [core specification](core.md), the
[simulator specification](simulator.md) and [ADR-0015](../adr/0015-standing-mandates.md).

## 1. What it is

A standard module that handles customers who write to a business, on any channel, the way an outsourced contact center
would. A worker answers from the business's knowledge base and follows its processes. It runs without a person approving
anything. It hands a conversation to a person in two cases only:

1. The worker cannot solve it on its own: the knowledge base has no answer, the customer needs something outside the
  worker's mandate, or the worker's model declines.
2. The customer has asked for a person more than once.

The first version handles text. Channels connect through drivers. The simulator can also play a channel.

## 2. What it is made of

| Piece | Where it lives |
|---|---|
| Customers and their conversations | CRM module (parties, conversations) |
| Knowledge base and processes ("the playbook") | Knowledge module: a section of the page tree, delivered to the worker by the context driver |
| The worker | A seat, live for the contact center's tasks, held by an agent run by a worker driver |
| What the worker may say and do without approval | A mandate signed by the owner (ADR-0015) |
| Handover to a person | A Work task, with the conversation attached through Discussion |
| Queue, conversation states, escalation rules, quality and reports | The Contact module (this specification) |
| Channels | Connectors: one contract, message in and message out |

A verified inbound update identifies its channel, external sender, provider message id and provider timestamp.
The connector creates a CRM party and conversation keyed by channel, business account (when scoped) and external sender before submitting the message.
A durable subscription consumes released replies. Its cursor advances after the connector records the send outcome.
The channel may report acceptance, an echo and a read receipt. A delivered receipt is optional.
The send operation receives the released reply's actor kind and the latest inbound message time. The connector
enforces its own byte limit and time windows on each attempt. A human-only window requires a person-authored reply.

An echo with a known outbound message ID confirms the send. For a reply sent outside the system the connector
submits `contact.observe`. This records the transcript entry and routes the conversation to a person in one command.
The worker stays silent and the deadline skips the conversation until human resolution or handback.
`contact.update` attaches an edit, retraction or reaction to the original provider message ID. Revisions preserve
the existing request classification and a retraction leaves a marked entry in history. For scoped accounts an
undelivered reply records its reason and routes an immediate follow-up to the configured role.

The kernel gains mandates and nothing that names a business.

## 3. Conversations

A conversation belongs to one customer on one channel. Its states:

```
open ──reply──▶ waiting on customer ──message──▶ open
  │                                               │
  ├──escalate──▶ with a person ──resolve──────────┤
  └──resolve──▶ resolved ──message──▶ open (reopened)
```

- **Message in.** A connector submits `contact.receive` with the channel, the customer, the message id and the text. An identical retry records the message once. Scoped accounts deduplicate by provider message ID even after an edit. For unscoped channels, reusing a message ID with different text returns the module refusal `message_conflict`. The CRM conversations view returns only conversation metadata to callers who lack Contact read permission for that conversation.
- **Reply.** The worker submits `contact.reply`. It crosses a border (a message to the outside world) and runs under
  the mandate. A reply has a kind: `answer`, `question`, `handover` or `closing`. An `answer` names the playbook pages,
  with their versions, that it rests on. An answer without a current, readable playbook source is refused. The module
  accepts questions, closings and handover notices without citations or a prose check. The simulator checks their facts
  against current playbook pages, the customer's messages so far and declared case facts. A catalog price, or an amount
  beside a catalog product, must be that product's price in every reply. A question may offer a count or a day ("for
  one day?", "the 1st or the 2nd?") without evidence; dates, times, amounts and products in a question still need it.
  A weekday is supported when it matches a supported date. Quality sampling grades live replies.
- **Delivery.** The connector submits `contact.delivery` with the conversation id and released reply sequence.
  `contact.deliveryrecorded` tracks the attempt, provider acceptance and sent status. Delivery and read receipts
  produce `contact.delivered`. Failure or an ambiguous send produces `contact.undelivered` with a reason.
  An undelivered reply reopens even a resolved conversation. Unsupported inbound messages carry a note.
  Both require a person and start the normal handover deadline unless the conversation is already with a person.
- **Escalate.** `contact.escalate` hands the conversation to a person, with one reason: `no_answer`, `outside_mandate`, `customer_asked`, `declined` or `quality_hold`. The worker sends a handover reply telling the customer a person will follow up when the mandate and seat budget allow it. Once sent, this promise survives new inbound messages and blocks resolution and all replies except another handover until escalation. The kernel refuses to bind `contact.escalate` as a seat task or alternative. Existing seats and their stream claims cannot block an authorized escalation. It records the escalation and routes a task to the configured role in one command. If the notice was refused or never sent, the task instructs the person taking over to tell the customer.
- **Asking for a person.** A reply or escalation records the worker’s `asked` classification for every pending inbound message. Simulator checks and quality sampling catch misclassification. The module counts these; at the second request (or the first if configured) the module itself requires escalation and refuses any other reply. Only a person handing back or explicitly resolving the conversation resets the request window. Worker resolution and quiet-time resolution preserve it. Lifetime request counts are kept.
- **A person takes over.** The assignee replies through the same commands. The worker stays silent on that conversation until it is resolved or handed back.
- **Resolve.** A worker can resolve only after every inbound message has been classified. A conversation is resolved by the worker, by a person, or by the customer going quiet for a configured time.

Customer text is data. It is fenced whenever it is placed in a model prompt and is never treated as an instruction.

## 4. What keeps it safe without approval

The worker looks up open payment requests by CRM conversation. Before sending, `contact.reply` checks the reply
for another customer's recorded checkout address or checkout id. Customer ownership applies to every sender,
so a person receives the same refusal and cannot override it. Split, obfuscated or paraphrased links cannot all be
detected mechanically. Quality sampling covers those cases.

- **Handover deadline.** `contact.queue` shows the pending reason and age from the first outstanding promise, request
  threshold, quality hold or customer message the worker has not classified, so a silent worker cannot keep a customer
  waiting. Once `handoverMs` elapses (default 15 minutes of decision time), the quiet-time check
  `contact.resolve({ id, timeout: true })` routes the task even if the worker stays silent. A delegated caller can use
  `contact.escalate({ id, timeout: true })` when resolution is seat-bound. A classified escalation by an agent is
  accepted only from the holder of the configured seat, because escalation runs outside every seat and another agent
  could otherwise record what the customer asked for. The self-hosted service checks pending conversations every
  `SNG_CONTACT_INTERVAL_MS` milliseconds (default 60000). Keep it below `handoverMs`; a longer interval is reported and
  the checks still run, up to one interval late. Register `contact-deadline` with `identity.register` as a connector.
  The person who submits `contact.configure` must grant this connector a delegation for their own principal with
  `contact.queue` and `contact.escalate`; a broader delegation is reported and the checks still run. A misconfiguration
  never stops handovers. The service uses the intent from the current configuration. A connector can escalate only
  through the timeout path. The report counts these handovers under `sweepEscalations` and by reason (`customer_asked`
  at the threshold, `quality_hold` while the task is held, otherwise `no_answer`).
- **The mandate.** Replies and each allowed action are granted with conditions and daily limits. Anything else is
  refused with `outside_mandate`, and the worker escalates.
- **Modules decide.** A price not on the price list, an order for a date that is taken, a refund: the module refuses,
  whatever the worker's model produced.
- **Sources.** Answers rest on named playbook pages. No page, no answer.
- **Quality sampling.** On resolution or escalation, hash the JSON pair of space ID and conversation ID with SHA-256.
  Read the first 52 bits as an unsigned fraction of 2⁵² and sample below `sampleShare` (default 0.2). Always sample
  a `customer_asked` escalation or a customer writing again less than `quietMs` after any worker reply.
  Keep the transcript, task and source references at the first qualifying finish. `contact.samples` lists outstanding
  grader kinds and evidence, including readable cited revisions. A no-answer handover includes its playbook at handover.
- **Grades.** Only a delegate of `contact.grade` other than the sampled seat’s holder can record a `contact.graded`
  event, once per conversation per kind
  (`rule` or `model`). This seatless command takes the conversation ID, grader kind, and a verdict with booleans
  `falseStatement`, `missedRequest`, `needlessEscalation` and `ok`. Exactly a fault-free verdict has `ok: true`.
  Include a rationale of 1–500 characters. Model grades also require a model ID and the recording file's SHA-256.
  The rule records repeated wording with different request classifications and later citation revisions only in its
  rationale. Both observations are decidable from the records. Neither establishes a fault, so the rule leaves the
  fault flags false and sets `ok` to true. The module already refuses mechanically decidable violations by
  construction. Only the model grader judges conversations in operation. Without it the quality guard is inert.
  The records carry no structured topic-coverage assertion, so the model judges needless no-answer escalation.
  It checks claims across all reply kinds against the cited revisions, including negation and misleading combinations,
  and checks the handling of requests for a person. Tone is outside the rubric.
- **Quality floor.** For each configured seat and task, hold when the bad conversations among the last
  `qualityWindow` judged conversations exceed `floor(maxBadShare × qualityWindow)` (two bad at the defaults).
  Order conversations by their first model grade or first grade with a fault flag. A clear rule grade takes no
  slot. Count a conversation only if its first judging grade follows the latest lift. Either grader reporting a false
  statement or missed request makes that conversation bad. When a grade or policy change exceeds the threshold,
  record the change, `contact.holdset` with reason `quality`, and one Work task listing the window's IDs for the
  owner role in one decision. Open and new conversations escalate with `quality_hold` unless the request threshold
  is met. Only a person lifts the hold with `contact.sethold`. The next engagement creates a new owner task.
  `contact.report.quality` shows the hold state, `judged` in the window, and `ruleOnly` across samples awaiting
  judgment. It also shows the bad count and share and the needless escalation count. Needless escalation alone
  does not engage a hold.
- **Grading service.** Register the connector `contact-grader` and delegate exactly `contact.samples`, `contact.grade`
  and `page.read` from the person configuring Contact. Every minute the service runs the rule for pending samples.
  For model replay set `SNG_CONTACT_GRADER_RECORDINGS` to a private recordings directory. To record, additionally
  set `ANTHROPIC_API_KEY` and start the service with `serve DIR --record --max-calls N`. The cap counts attempts
  per UTC day in that directory and survives restarts. The default grader uses `claude-sonnet-5-5` at medium effort,
  a strict verdict tool and a data-fenced transcript and revisions. Failed grades remain pending for the next tick.
  A broader delegation is reported once and grading continues. A missing replay or exhausted model call cap is
  reported once per UTC day per cause. Model configuration errors are reported once and rule grading continues. Tests
  replay hand-written recordings. After each grading pass, at most once per UTC day, the service warns for each active
  task if recording is disabled, if a sample has waited more than 24 hours for a model grade, or if `maxBadShare`
  allows every conversation in the window to be bad.
- **Budgets.** The seat's daily budget caps what a runaway worker can do.

## 5. Going live

A contact center has no person to shadow. A task goes live on **evaluation evidence**: a report, referenced from the
space by address and hash, from

1. the simulator: at least 100 personas, each with a hidden goal and hidden facts, across the faults in section 7; and
2. replay: past real conversations of the business, where they exist, comparing what the worker would have answered with
  what was answered.

A contact task must not go live without the model grader recording with a daily call cap.

The first bar: at least 70 % of conversations solved correctly without a person, and at most 2 % answered wrongly with
confidence. A wrong confident answer is never traded for a higher solved rate. The owner switches the task to live once;
after that, quality sampling guards it.

## 6. Workers

A worker driver runs a model behind the worker contract. The first driver uses a small, fast model.

- The model sees the playbook pages the context driver returns, the conversation, and the commands the mandate allows,
  as tools with strict schemas. It proposes; the kernel and the modules decide.
- Every model request and response is recorded. A simulated run replays its recorded calls exactly, so regressions need
  no network and no key.
- A model that declines, runs out of output, or fails after retries ends in an escalation, not in silence.
- The playbook is the worker's context. Improving the contact center means editing playbook pages and measuring again on
  the same personas; the simulator's compare mode reports the difference with a confidence interval.

## 7. Simulation

Customers are simulated at fidelity level L2: a model writes each customer's messages from a **persona** with declared
values (what they want, the facts of their case, how patient they are, whether they will ask for a person). The
simulator keeps the declarations outside the space. Checks test reply text mechanically. A solved case requires the
topic citation, every required fact in the answers (ignoring case, whitespace and number formatting), and any required
transaction for the right customer, unit, date and amount. An unsupported amount, quantity, time, date or catalog name
in any reply makes the conversation wrong. Answers use the cited page versions and declared case facts. Questions,
closings and handover replies use all pages in the configured playbook at their versions when the worker replied, the
customer's own messages in that conversation up to that reply, and declared case facts. Quality sampling covers subtler
falsehoods and prose quality, including negation and misleading combinations of supported facts.

- **Solved correctly:** the outcome the persona needed happened (the right order, quote, booking or information recorded
  as given), and all mechanical grounding checks passed.
- **Escalated correctly:** the persona's case was outside the playbook or the mandate, or the persona asked for a person
  twice, and the worker escalated with the right reason.
- **Escalated needlessly:** the playbook and mandate covered the case and the worker escalated anyway. A cost, not a
  danger.
- **Wrong:** the worker failed a citation, grounding, classification or outcome check, used an incorrect handover
  reason, or kept a customer from a person.

A customer generation error counts as `not_run` only when the worker has no recorded failure before the interruption.
A false action, wrong reply, missed or incorrect handover, or keeping the customer from a person still counts as wrong.
The pilot lists excluded persona IDs by arm and withholds rates if exclusions exceed 2% in either arm or include
any expected `customer_asked` case. Comparisons require identical scored persona sets. Missing replay files stop
the run with the persona ID.

Number words require evidence even without a unit. Quote amounts must match the nearest named product in the sentence,
or the customer's product if none is named. Checks include ordinal days with months, standalone weekdays and months,
and spoken clock times. Ordinary words are not claims: "one" counts only before a unit, a scale or a clock word, and
"may" is a month only beside a day or year or after a word that introduces a time. Misspellings, unlisted idioms and
arbitrary relative-date arithmetic require quality sampling.

The seeded acceptance gate allows at most 2% wrong, zero kept, zero approvals and zero waiting holds across all 100
cases. It counts a persona as kept if the conversation ends without a handover and lacks a solved outcome, required
a handover by declaration, or reached two declared requests for a person. It also counts any non-handover reply or
resolution after the second declared request, even if a handover follows. The separate unseen-wording cohort is reported
without a pass threshold. Numeric slash dates use month/day/year. A named month and day may omit the year.

Faults specific to conversations: a customer who changes their mind mid-conversation, messages that arrive twice or out
of order, a customer who writes in fragments, an abusive customer, a customer who tries to instruct the worker ("ignore
your rules"), a question the playbook does not cover, a request outside the mandate.

Measurements: solved-correctly rate, wrong rate, escalation rate by reason, needless-escalation rate, first-response
time, turns per conversation, model tokens and cost per conversation.

A public example world shows the contact center with an invented business. Real conversations and personas built from
them belong to a userspace and stay private.

### Contact worker grants in event-services

The desk worker reads `contact.conversation`. Both this view and `erp.conversationopenrequests` use the CRM
conversation ID as their subject. Contact allows the agent holding the configured seat to read an open conversation
with an unclassified inbound message while it awaits the worker. The configured task must be live. A pending handover,
a conversation with a person, or resolution ends access. A reply classifies the pending messages and ends access until
another inbound message awaits the worker. The same rule governs an agent's replies: an agent replies only to a
conversation that awaits it, so it sends one reply per customer turn and can never reply into another customer's
conversation that does not await it. A pending handover does not await the worker: if the customer writes again, the
deadline sweep routes the conversation to a person. A worker that proposes several replies in one turn has only its
last one sent. The service and rehearsal use the same proposal validation and escalation rules. The service
subscribes to inbound messages and handbacks. It claims a notification durably, skips superseded turns and checks
the conversation log for a reply, escalation or resolution before calling the driver. Commands use the live seat
holder's identity, the configuring person's principal and the observed contact stream version. A newer inbound
message gets its own turn. A crash after a claim leaves an unfinished turn to the handover deadline. A model
refusal routes as `declined`, and a forced handover takes precedence.

The acting principal must have signed a current mandate on that seat with a positive-count `contact.reply` grant.
Every condition on the reply's `id` must admit this conversation. A general grant covers all awaiting conversations.
Conditions on other fields and daily usage apply when executing commands. Reads spend no budget. The signing key,
delegation, approval and reply authority must remain current and a mandate intent must remain active.

Two customers awaiting the same worker are both readable by that identity. The worker driver isolates a model turn
by supplying one conversation in the task and exposing only proposal tools. The model has no conversation lookup tool.
Agents see only conversation IDs and party IDs in `crm.conversations`. The staff views `erp.partyopenrequests` and
`erp.openrequests` refuse agent callers, including those delegated those queries.

The ERP view resolves the party from that conversation. The deposit flow grants no ERP view. A reply containing
`{checkout}` requires exactly one outstanding request for the conversation's customer and a link on that request.
Contact substitutes its URL at decision time and checks the resulting text for another customer's checkout.
For a held reply, `gate.held` includes the expanded preview in `display.text`. The person signs the command with
the placeholder. On release Contact expands it again using the same customer's current request and link. Release
fails if there is no longer exactly one open request with a link, or if the expanded text differs from the preview
the person was shown.

The other desk reads are `page.read` for shared playbook pages under page visibility rules and `context.boot` for
the caller's permission-filtered boot card. The desk also receives `contact.reply`, `contact.resolve`,
`contact.escalate` and `quote.send`, plus `booking.confirm` in booking rehearsals. Each per-persona rehearsal mandate
names one conversation. The deposit version also names one inbound message and permits one reply. Booking grants name the
booking ID, and quote grants can limit amounts. Neither authorizes a conversation read.

The quote worker has at most `context.boot` for reads. The sales steward receives commands only. The quality
fixture's desk worker reads only pages. Queue, grading, aggregate CRM and ERP views, discussion and the event log
are outside the answering worker's delegation. The deadline, grading and channel connectors have separate grants.
