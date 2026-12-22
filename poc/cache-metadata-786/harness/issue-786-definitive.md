## Definitive result: append-only metadata transport passes the cache POC

The temp-only metadata candidate now reproduces the original bust on the controls and solves it on both candidate versions, including a real OpenCode tool loop. No global config, running plugin, or production files were changed.

### Candidate behavior

- Prompt admission stores the current relevance in `ocsiRelevance` metadata. The context hook delivers that relevance in outgoing user content instead of changing the cached system prefix.
- A newly admitted, not-yet-delivered user message can receive current relevance directly. An already-delivered user message keeps its previous bytes.
- A correction discovered after delivery appends one request-only `ocsi-relevance-update` user message. Retries remove and rebuild only that trailing update; they do not rewrite conversation history.
- Synthetic messages without metadata remain untouched. The synthetic-only arm has no generated relevance marker or update message.

### Controlled fake-host matrix

I ran 13 arms against loaded `0.55.0`, clean local `0.52.1`, `meta-loaded`, and `meta-local-head`: stable, changed, forced, retry, reload, new-row, compaction, mid-turn correction, marker collision, mixed synthetic, synthetic-only, queued admission, and reload-context.

`validate-metadata.py` passes **48 assertions**. Every post-initial request in both metadata candidates is a cache hit. The controls reproduce the bug: `changed`, `newrow`, `queued`, `reload-context`, and `midturn` each have a second request with `cached: 0` and `cacheHit: false`.

For mid-turn correction, both controls change the system hash from `5fb2a229a2e5` to `369fa3526870` and bust. Both candidates keep `32050438f6f2` across all deliveries, preserve the original user bytes, and deliver the corrected row in one append-only update. The third request does not duplicate that update.

Reproduce:

```sh
cd /private/var/folders/52/f2djt5m14xl6vty9dxvf0xk40000gn/T/opencode/ocsi-version-ab-20261221
for v in loaded local-head meta-loaded meta-local-head; do
  for m in stable changed forced retry reload newrow compaction midturn marker synthetic synthetic-only queued reload-context; do
    bun metadata-lab.ts "$v" "$m" > "metadata-clean-$v-$m.log" 2>&1
  done
done
python3 validate-metadata.py
```

### Real OpenCode host and request-body inspection

The final `real-host-midturn.ts` probe uses a real custom tool to apply the correction during a model tool loop. Its empty input schema is omitted; that was a probe-registration issue, not a candidate requirement.

```sh
bun real-host-midturn.ts loaded
bun real-host-midturn.ts meta-loaded
bun real-host-midturn.ts meta-local-head
bun real-host-probe.ts loaded
bun real-host-probe.ts meta-loaded
bun real-host-probe.ts meta-local-head
```

The proxy captured every outgoing request body and EVO usage receipt in each run's `evo-requests.jsonl`. In the final mid-turn runs:

- Loaded control: the correction request had `prompt_tokens: 9793` but only `cached_tokens: 1907`, the stable system-prefix portion.
- `meta-loaded`: the correction request had `prompt_tokens: 9974` and `cached_tokens: 9810`; the follow-up also hit.
- `meta-local-head`: the correction request had `prompt_tokens: 9770` and `cached_tokens: 9606`; the follow-up also hit.
- Both candidates delivered `corrected alpha guidance` and the new epsilon row in the outgoing user update. The control instead changed the system relevance bytes.

Ordinary real-host turns also stayed warm on both candidates. The loaded control reproduced a partial-prefix bust when prompt selection changed.

### Regression checks

The targeted cache suites match the unmodified controls exactly:

- `loaded` and `meta-loaded`: `103 pass, 2 fail`; the same two pre-existing epoch-freeze failures.
- `local-head` and `meta-local-head`: `79 pass, 0 fail`.
- Lifecycle tests: `loaded` and `meta-loaded` pass `26/26`. The local-head copies retain the same pre-existing `withTempStore` harness error as the unmodified local-head copy.

I would advance the append-only metadata candidate rather than the rejected freeze or request-only tail. It is still a temp POC awaiting source-port review, not a production deployment.
