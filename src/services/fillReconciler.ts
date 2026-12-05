import { ENV } from '../config/env';
import fetchData from '../utils/fetchData';
import Logger from '../utils/logger';
import { getUserActivityModel } from '../models/userHistory';
import { getCopyFillModel } from '../models/copyFills';
import { UserActivityInterface } from '../interfaces/User';

interface WalletTrade {
    transactionHash: string;
    timestamp: number;
    conditionId: string;
    size: number;
    usdcSize: number;
    price: number;
    asset: string;
    side: 'BUY' | 'SELL';
    title?: string;
    slug?: string;
    eventSlug?: string;
}

const RECONCILE_INTERVAL_SECONDS = parseInt(
    process.env.FILL_RECONCILE_INTERVAL_SECONDS || '60',
    10
);
const LOOKBACK_HOURS = parseFloat(process.env.FILL_RECONCILE_LOOKBACK_HOURS || '24');
const MATCH_WINDOW_HOURS = parseFloat(process.env.FILL_RECONCILE_MATCH_WINDOW_HOURS || '24');
const IMMEDIATE_FILL_WINDOW_SECONDS = 3;

const RECONCILE_INTERVAL_MS = Math.max(10, RECONCILE_INTERVAL_SECONDS) * 1000;
const LOOKBACK_SECONDS = Math.max(1, LOOKBACK_HOURS) * 60 * 60;
const MATCH_WINDOW_SECONDS = Math.max(1, MATCH_WINDOW_HOURS) * 60 * 60;

const userActivityModels = ENV.USER_ADDRESSES.map((address) => ({
    address,
    model: getUserActivityModel(address),
}));

let isRunning = true;

export const stopFillReconciler = () => {
    isRunning = false;
    Logger.info('Fill reconciler shutdown requested...');
};

const fetchWalletTradesBatch = async (
    offset: number,
    limit: number
): Promise<WalletTrade[]> => {
    const url = `https://data-api.polymarket.com/activity?user=${ENV.PROXY_WALLET}&type=TRADE&limit=${limit}&offset=${offset}`;
    const data = await fetchData(url);
    if (!Array.isArray(data)) {
        return [];
    }
    return data as WalletTrade[];
};

const fetchWalletTradesSince = async (sinceTimestamp: number): Promise<WalletTrade[]> => {
    const limit = 100;
    let offset = 0;
    const collected: WalletTrade[] = [];
    let done = false;

    while (!done) {
        const batch = await fetchWalletTradesBatch(offset, limit);
        if (batch.length === 0) {
            break;
        }

        for (const trade of batch) {
            if (trade.timestamp < sinceTimestamp) {
                done = true;
                break;
            }
            collected.push(trade);
        }

        if (batch.length < limit) {
            break;
        }
        offset += limit;
    }

    return collected;
};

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

const reconcileSellCostBasis = async (
    UserActivity: ReturnType<typeof getUserActivityModel>,
    fill: WalletTrade
): Promise<{ soldCostUsd?: number; realizedPnlUsd?: number }> => {
    const previousBuys = await UserActivity.find({
        asset: fill.asset,
        conditionId: fill.conditionId,
        side: 'BUY',
        bot: true,
        myBoughtSize: { $exists: true, $gt: 0 },
    }).exec();

    const totalBoughtTokens = previousBuys.reduce(
        (sum, buy) => sum + (buy.myBoughtSize || 0),
        0
    );
    const totalBoughtUsd = previousBuys.reduce((sum, buy) => {
        if (typeof buy.myBoughtUsd === 'number' && Number.isFinite(buy.myBoughtUsd)) {
            return sum + buy.myBoughtUsd;
        }
        const estimatedUsd = (buy.myBoughtSize || 0) * (buy.price || 0);
        return sum + estimatedUsd;
    }, 0);

    if (totalBoughtTokens <= 0) {
        return {};
    }

    const sellPercentage = Math.min(1, fill.size / totalBoughtTokens);
    const soldCostUsd = totalBoughtUsd > 0 ? totalBoughtUsd * sellPercentage : undefined;
    const realizedPnlUsd =
        soldCostUsd !== undefined ? fill.usdcSize - soldCostUsd : undefined;

    if (sellPercentage >= 0.99) {
        await UserActivity.updateMany(
            {
                asset: fill.asset,
                conditionId: fill.conditionId,
                side: 'BUY',
                bot: true,
                myBoughtSize: { $exists: true, $gt: 0 },
            },
            { $set: { myBoughtSize: 0, myBoughtUsd: 0 } }
        );
    } else {
        for (const buy of previousBuys) {
            const originalSize = buy.myBoughtSize || 0;
            if (originalSize <= 0) {
                continue;
            }
            const buyCostUsd =
                typeof buy.myBoughtUsd === 'number' && Number.isFinite(buy.myBoughtUsd)
                    ? buy.myBoughtUsd
                    : originalSize * (buy.price || 0);
            const newSize = originalSize * (1 - sellPercentage);
            const newCostUsd = buyCostUsd * (1 - sellPercentage);
            await UserActivity.updateOne(
                { _id: buy._id },
                { $set: { myBoughtSize: newSize, myBoughtUsd: newCostUsd } }
            );
        }
    }

    return { soldCostUsd, realizedPnlUsd };
};

export const reconcileFill = async (fill: WalletTrade) => {
    const CopyFill = getCopyFillModel();
    const existing = await CopyFill.findOne({ transactionHash: fill.transactionHash }).exec();
    if (existing) {
        return;
    }

    const candidates: { trade: UserActivityInterface; address: string }[] = [];

    for (const { address, model } of userActivityModels) {
        const query = {
            asset: fill.asset,
            conditionId: fill.conditionId,
            side: fill.side,
            bot: true,
        };
        const trades = (await model.find(query).exec()) as UserActivityInterface[];
        for (const trade of trades) {
            if (fill.side === 'BUY' && isBuyCandidate(trade, fill)) {
                candidates.push({ trade, address });
            } else if (fill.side === 'SELL' && isSellCandidate(trade, fill)) {
                candidates.push({ trade, address });
            }
        }
    }

    const match = chooseBestCandidate(candidates, fill);
    if (!match) {
        await CopyFill.create({
            transactionHash: fill.transactionHash,
            timestamp: fill.timestamp,
            side: fill.side,
            asset: fill.asset,
            conditionId: fill.conditionId,
            size: fill.size,
            usdcSize: fill.usdcSize,
            price: fill.price,
            matched: false,
        });
        return;
    }

    const UserActivity = getUserActivityModel(match.address);
    if (fill.side === 'BUY') {
        await UserActivity.updateOne(
            { _id: match.trade._id },
            {
                $inc: {
                    myBoughtSize: fill.size,
                    myBoughtUsd: fill.usdcSize,
                },
                $set: { bot: true },
            }
        );
    } else {
        const { soldCostUsd, realizedPnlUsd } = await reconcileSellCostBasis(
            UserActivity,
            fill
        );
        const incPayload: Record<string, number> = {
            mySoldSize: fill.size,
            mySoldUsd: fill.usdcSize,
        };
        if (typeof soldCostUsd === 'number' && Number.isFinite(soldCostUsd)) {
            incPayload.mySoldCostUsd = soldCostUsd;
        }
        if (typeof realizedPnlUsd === 'number' && Number.isFinite(realizedPnlUsd)) {
            incPayload.myRealizedPnlUsd = realizedPnlUsd;
        }

        await UserActivity.updateOne(
            { _id: match.trade._id },
            { $inc: incPayload, $set: { bot: true } }
        );
    }

    await CopyFill.create({
        transactionHash: fill.transactionHash,
        timestamp: fill.timestamp,
        side: fill.side,
        asset: fill.asset,
        conditionId: fill.conditionId,
        size: fill.size,
        usdcSize: fill.usdcSize,
        price: fill.price,
        matched: true,
        matchedTrader: match.address,
        matchedTradeId: match.trade._id,
    });
};

const fillReconciler = async () => {
    Logger.info(`Fill reconciler started (interval ${RECONCILE_INTERVAL_SECONDS}s)`);
    const CopyFill = getCopyFillModel();

    while (isRunning) {
        try {
            const latestFill = await CopyFill.findOne().sort({ timestamp: -1 }).exec();
            const sinceTimestamp = latestFill?.timestamp
                ? Math.max(0, latestFill.timestamp - 60)
                : Math.floor(Date.now() / 1000) - LOOKBACK_SECONDS;

            const fills = await fetchWalletTradesSince(sinceTimestamp);
            if (fills.length > 0) {
                Logger.info(`Reconciling ${fills.length} wallet fill(s)...`);
            }

            for (const fill of fills) {
                await reconcileFill(fill);
            }
        } catch (error) {
            Logger.warning(`Fill reconciler error (network?): ${error}`);
        }

        if (!isRunning) break;
        await new Promise((resolve) => setTimeout(resolve, RECONCILE_INTERVAL_MS));
    }

    Logger.info('Fill reconciler stopped');
};

export default fillReconciler;
