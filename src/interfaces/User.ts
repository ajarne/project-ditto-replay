import mongoose from 'mongoose';

export interface UserActivityInterface {
    _id: mongoose.Types.ObjectId;
    proxyWallet: string;
    timestamp: number;
    conditionId: string;
    type: string;
    size: number;
    usdcSize: number;
    transactionHash: string;
    price: number;
    asset: string;
    side: string;
    outcomeIndex: number;
    title: string;
    slug: string;
    icon: string;
    eventSlug: string;
    outcome: string;
    name: string;
    pseudonym: string;
    bio: string;
    profileImage: string;
    profileImageOptimized: string;
    bot: boolean;
    botExcutedTime: number;
    myBoughtSize?: number; // Tracks actual tokens we bought
    myBoughtUsd?: number; // Tracks actual USD spent on buys
    mySoldSize?: number; // Tracks actual tokens sold
    mySoldUsd?: number; // Tracks actual USD received from sells
    mySoldCostUsd?: number; // Cost basis for sold tokens
    myRealizedPnlUsd?: number; // Realized PnL from sells
    botPlacedAtMs?: number; // When the bot placed the copy order (ms)
    botCopyUsd?: number; // Intended USD size for the copy
    botCopyTokens?: number; // Intended token size for the copy
}

export interface UserPositionInterface {
    _id: mongoose.Types.ObjectId;
    proxyWallet: string;
    asset: string;
    conditionId: string;
    size: number;
    avgPrice: number;
    initialValue: number;
    currentValue: number;
    cashPnl: number;
    percentPnl: number;
    totalBought: number;
    realizedPnl: number;
    percentRealizedPnl: number;
    curPrice: number;
    redeemable: boolean;
    mergeable: boolean;
    title: string;
    slug: string;
    icon: string;
    eventSlug: string;
    outcome: string;
    outcomeIndex: number;
    oppositeOutcome: string;
    oppositeAsset: string;
    endDate: string;
    negativeRisk: boolean;
}
