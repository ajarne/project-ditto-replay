# Project Ditto: matching a fill to an order

A copied order can be partly filled, seen again during reconciliation, or reported near another order in the same market. [matching.ts](matching.ts) extracts the candidate-selection logic from a local adaptation of the Polymarket copy bot identified in the source README as `vIadmeer/polymarket-copy-bot`. The upstream MIT notice is preserved in [LICENSE.md](LICENSE.md). This is an offline excerpt, not a claim of authorship of the upstream bot.

The matcher filters by asset, market, side and remaining tracked quantity, then selects the nearest eligible timestamp within its lookback window. One important limit: two equally plausible candidates cannot be distinguished by timestamps alone. A definitive execution ID would be stronger evidence. This demo matches a fill; it is not a complete idempotent accounting system.

Run with **Node 24** (built-in TypeScript stripping, no install):
```sh
node --test matching.test.mjs
```

The fixtures use synthetic labels only. No wallet access, database, network client or order placement.
