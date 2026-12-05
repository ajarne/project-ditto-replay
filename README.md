# Project Ditto: trade monitoring and fill reconciliation

This repository contains the copy bot's [trade monitor](src/services/tradeMonitor.ts), [order sizing rules](src/config/copyStrategy.ts), [fill reconciler](src/services/fillReconciler.ts) and MongoDB models. The [historical execution loop](historical/src/services/tradeExecutor.ts) and [order-placement logic](historical/src/utils/postOrder.ts) are available for code review, outside the build. The runnable monitor **cannot sign or submit orders**: it only reads public exchange data and writes to a dedicated local MongoDB database. No original wallet bootstrap, dependency lock, credentials or trading records are included.

With Node 24, run `npm ci --ignore-scripts` and `npm test`. To start the monitor, run MongoDB on localhost, set `USER_ADDRESSES` (comma-separated public addresses to watch) and `PROXY_WALLET` (one public address whose fills to reconcile), then run `npm start`. Do not supply a signing key. Without recorded copy orders in the dedicated `ditto_public_monitor` database, fills will be unmatched; this is expected.

## Worked example

A copied order can be partly filled, seen again during reconciliation, or reported near another order in the same market. [matching.ts](matching.ts) extracts the candidate-selection logic from a local adaptation of the Polymarket copy bot identified in the source README as `vIadmeer/polymarket-copy-bot`. The upstream MIT notice is preserved in [LICENSE.md](LICENSE.md). This is an offline excerpt, not a claim of authorship of the upstream bot.

The matcher filters by asset, market, side and remaining tracked quantity, then selects the nearest eligible timestamp within its lookback window. One important limit: two equally plausible candidates cannot be distinguished by timestamps alone. A definitive execution ID would be stronger evidence. This demo matches a fill; it is not a complete idempotent accounting system.

Run with **Node 24** (built-in TypeScript stripping, no install):
```sh
node --test matching.test.mjs
```

The standalone fixtures use synthetic labels only and do not need a database or network access.
