// Offline excerpt of the Project Ditto fill reconciler. See LICENSE.md.
export interface UserActivityInterface {
    timestamp: number; botPlacedAtMs?: number; side: 'BUY' | 'SELL'; bot: boolean;
    asset: string; conditionId: string; myBoughtUsd?: number; botCopyUsd?: number;
    mySoldSize?: number; botCopyTokens?: number;
}
export interface WalletTrade {
    timestamp: number; side: 'BUY' | 'SELL'; asset: string; conditionId: string;
}
const MATCH_WINDOW_SECONDS = 24 * 3600;
const IMMEDIATE_FILL_WINDOW_SECONDS = 3;
const getCandidateTimestamp = (trade: UserActivityInterface): number => {
    if (typeof trade.botPlacedAtMs === 'number' && Number.isFinite(trade.botPlacedAtMs)) {
        return Math.floor(trade.botPlacedAtMs / 1000);
    }
    return trade.timestamp;
};

const isBuyCandidate = (trade: UserActivityInterface, fill: WalletTrade): boolean => {
    if (trade.side !== 'BUY') {
        return false;
    }
    if (!trade.bot) {
        return false;
    }
    if (trade.asset !== fill.asset || trade.conditionId !== fill.conditionId) {
        return false;
    }
    const trackedUsd = typeof trade.myBoughtUsd === 'number' ? trade.myBoughtUsd : 0;
    if (trackedUsd <= 0) {
        return true;
    }
    if (
        typeof trade.botCopyUsd === 'number' &&
        Number.isFinite(trade.botCopyUsd) &&
        trackedUsd < trade.botCopyUsd - 0.01
    ) {
        return true;
    }
    return false;
};

const isSellCandidate = (trade: UserActivityInterface, fill: WalletTrade): boolean => {
    if (trade.side !== 'SELL') {
        return false;
    }
    if (!trade.bot) {
        return false;
    }
    if (trade.asset !== fill.asset || trade.conditionId !== fill.conditionId) {
        return false;
    }
    const trackedTokens = typeof trade.mySoldSize === 'number' ? trade.mySoldSize : 0;
    if (trackedTokens <= 0) {
        return true;
    }
    if (
        typeof trade.botCopyTokens === 'number' &&
        Number.isFinite(trade.botCopyTokens) &&
        trackedTokens < trade.botCopyTokens - 0.0001
    ) {
        return true;
    }
    return false;
};

const chooseBestCandidate = (
    candidates: { trade: UserActivityInterface; address: string }[],
    fill: WalletTrade
): { trade: UserActivityInterface; address: string } | undefined => {
    let best: { trade: UserActivityInterface; address: string } | undefined;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const candidate of candidates) {
        const candidateTime = getCandidateTimestamp(candidate.trade);
        const timeDiff = Math.abs(fill.timestamp - candidateTime);
        if (timeDiff > MATCH_WINDOW_SECONDS) {
            continue;
        }

        const placedAtMs = candidate.trade.botPlacedAtMs;
        if (
            typeof placedAtMs === 'number' &&
            Number.isFinite(placedAtMs) &&
            Math.abs(fill.timestamp * 1000 - placedAtMs) <=
                IMMEDIATE_FILL_WINDOW_SECONDS * 1000
        ) {
            const trackedUsd =
                fill.side === 'BUY' && typeof candidate.trade.myBoughtUsd === 'number'
                    ? candidate.trade.myBoughtUsd
                    : 0;
            const trackedTokens =
                fill.side === 'SELL' && typeof candidate.trade.mySoldSize === 'number'
                    ? candidate.trade.mySoldSize
                    : 0;
            if (trackedUsd > 0 || trackedTokens > 0) {
                continue;
            }
        }

        if (timeDiff < bestScore) {
            bestScore = timeDiff;
            best = candidate;
        }
    }

    return best;
};

export function matchFill(candidates: {trade: UserActivityInterface; address: string}[], fill: WalletTrade) {
    const compatible = candidates.filter(({trade}) =>
        fill.side === 'BUY' ? isBuyCandidate(trade, fill) : isSellCandidate(trade, fill));
    return chooseBestCandidate(compatible, fill);
}
