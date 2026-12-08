# Rehearsing the Lantern Rental desk

Run the 100 invented cases offline with `bun examples/event-services/contact-pilot.ts --worker scripted`. Each visitor
starts in a fresh, identically configured space. The scenario signs a standing mandate once during setup. Handover routes a
Work task to a person.

To replay the two hand-written examples, run:

```sh
bun examples/event-services/contact-pilot.ts --l2 --directory examples/event-services/contact-fixtures --persona visitor-1 --persona visitor-81
```

The examples cover a cited collection answer and a worker cut off on a repairs question. Their usage numbers are fixture
data. A missing worker recording routes the case to a person and increments `workerErrors`. A missing L2 customer recording
stops replay.

## Measured pilot

Once the owner has approved the estimated spend and a key is available in the environment, start with one case. Supply the
provider's current input, output, cache-read and cache-write rates in dollars per million tokens. For example, with those
four comma-separated numbers in `RATES`:

```sh
bun examples/event-services/contact-pilot.ts --persona visitor-1 --l2 --record --max-calls 10 --prices "$RATES" --directory .scratch/pilot
```

Replay by removing `--record` and keeping the directory and prices. Omit `--l2` for scripted customer messages. Omit
`--persona visitor-1` for the full cohort. Recordings include prompts and messages and belong in a private directory.

For the default cohort, the turn estimate is 129. Budget for about 258 worker calls (proposal and end of turn), plus 129
customer calls for L2, or **387 calls** before retries. The command prints expected calls, estimated cost and the maximum
calls over all patience turns and comparison arms. Each worker turn allows up to 12 model responses of three attempts each.
L2 allows three attempts per customer turn. The required cap counts actual network attempts across both drivers, including
retries. Reaching it ends recording and reports completed arms. The model can take more turns, tools and retries. Exact
request matches reuse existing recordings. Compare can require recordings for both arms.

A solved verdict requires the correct cited page version, every needed fact in answer text, and any required quote or
booking with the correct transaction details. The checks normalize case, whitespace and number formatting. A wrong verdict
records an unsupported specific (amount, quantity, time, date or catalog name), incorrect source, classification, action or
escalation reason, or an unresolved case kept from a person. These checks cannot establish whether the prose is true in
context. Negation, misleading combinations of supported facts and other subtle falsehoods require quality sampling (#120).

Read `solvedRate` and `wrongRate` separately. The model target is at least 70% solved, at most 2% wrong, and zero `kept`. A
gain in solved rate cannot offset a rise in wrong answers. Inspect needless handovers, escalation reasons, response time,
turns and usage to locate the cost of safer handling. Cost is an estimate from reported tokens and the selected prices.

## Comparing playbooks

`bun examples/event-services/contact-pilot.ts --worker scripted --compare` measures the effect of restoring the packing
page. To compare your own revisions, add `--a before.json --b after.json`. Each file maps topic IDs to page bodies. Keep
topic IDs stable for citation scoring. The quote page includes its price table as a JSON object after the introductory text.
The report gives B minus A in rate units and a paired 95% bootstrap interval over the same visitors. An interval spanning
zero leaves the direction uncertain for this cohort.
