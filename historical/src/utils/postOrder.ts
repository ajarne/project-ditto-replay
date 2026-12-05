import { ClobClient, OrderType, Side } from '@polymarket/clob-client';
import { ENV } from '../config/env';
import { UserActivityInterface, UserPositionInterface } from '../interfaces/User';
import { getUserActivityModel } from '../models/userHistory';
import Logger from './logger';
import { calculateOrderSize, CopyStrategy, getTradeMultiplier } from '../config/copyStrategy';

const RETRY_LIMIT = ENV.RETRY_LIMIT;
const COPY_STRATEGY_CONFIG = ENV.COPY_STRATEGY_CONFIG;

// Legacy parameters (for backward compatibility in SELL logic)
const TRADE_MULTIPLIER = ENV.TRADE_MULTIPLIER;
const COPY_PERCENTAGE = ENV.COPY_PERCENTAGE;

// Polymarket minimum order sizes
const MIN_ORDER_SIZE_USD = 1.0; // Minimum order size in USD for BUY orders
const MIN_ORDER_SIZE_TOKENS = 1.0; // Minimum order size in tokens for SELL/MERGE orders
const PRICE_BUFFER_USD = 0.02; // Price buffer applied to trader price for limit orders
const LIMIT_ORDER_TTL_SECONDS = 60 * 60; // 1 hour

const getTraderLabel = (trade: UserActivityInterface, userAddress: string): string => {
    const name = trade.pseudonym?.trim() || trade.name?.trim();
    if (name) {
        return name;
    }
    return `${userAddress.slice(0, 6)}...${userAddress.slice(-4)}`;
};

const extractOrderError = (response: unknown): string | undefined => {
    if (!response) {
        return undefined;
    }

    if (typeof response === 'string') {
        return response;
    }

    if (typeof response === 'object') {
        const data = response as Record<string, unknown>;

        const directError = data.error;
        if (typeof directError === 'string') {
            return directError;
        }

        if (typeof directError === 'object' && directError !== null) {
            const nested = directError as Record<string, unknown>;
            if (typeof nested.error === 'string') {
                return nested.error;
            }
            if (typeof nested.message === 'string') {
                return nested.message;
            }
        }

        if (typeof data.errorMsg === 'string') {
            return data.errorMsg;
        }

        if (typeof data.message === 'string') {
            return data.message;
        }
    }

    return undefined;
};

const isInsufficientBalanceOrAllowanceError = (message: string | undefined): boolean => {
    if (!message) {
        return false;
    }
    const lower = message.toLowerCase();
    return lower.includes('not enough balance') || lower.includes('allowance');
};

const getOrderIdFromResponse = (response: unknown): string | undefined => {
    if (!response || typeof response !== 'object') {
        return undefined;
    }
    const data = response as Record<string, unknown>;
    if (typeof data.orderID === 'string') {
        return data.orderID;
    }
    if (typeof data.orderId === 'string') {
        return data.orderId;
    }
    if (typeof data.id === 'string') {
        return data.id;
    }
    return undefined;
};

const clampLimitPrice = async (
    clobClient: ClobClient,
    tokenId: string,
    rawPrice: number
): Promise<number> => {
    try {
        const tickSizeStr = await clobClient.getTickSize(tokenId);
        const tickSize = parseFloat(tickSizeStr);
        const minPrice = tickSize;
        const maxPrice = 1 - tickSize;
        const bounded = Math.min(Math.max(rawPrice, minPrice), maxPrice);
        if (bounded !== rawPrice) {
            Logger.warning(
                `Limit price adjusted to tick bounds: $${rawPrice.toFixed(4)} -> $${bounded.toFixed(4)}`
            );
        }
        return bounded;
    } catch (error) {
        Logger.warning(`Failed to fetch tick size, using raw limit price: ${error}`);
        return rawPrice;
    }
};

const scheduleLimitOrderCancel = (clobClient: ClobClient, orderId: string) => {
    setTimeout(() => {
        clobClient
            .cancelOrder({ orderID: orderId })
            .then(() => Logger.info(`Limit order ${orderId} canceled after 1h`))
            .catch((error) =>
                Logger.warning(`Failed to cancel limit order ${orderId}: ${error}`)
            );
    }, LIMIT_ORDER_TTL_SECONDS * 1000);
};

const postOrder = async (
    clobClient: ClobClient,
    condition: string,
    my_position: UserPositionInterface | undefined,
    user_position: UserPositionInterface | undefined,
    trade: UserActivityInterface,
    my_balance: number,
    my_total_capital: number,
    trader_total_capital: number,
    userAddress: string
) => {
    const UserActivity = getUserActivityModel(userAddress);
    //Merge strategy
    if (condition === 'merge') {
        Logger.info('Executing MERGE strategy...');
        if (!my_position) {
            Logger.warning('No position to merge');
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
            return;
        }
        let remaining = my_position.size;

        // Check minimum order size
        if (remaining < MIN_ORDER_SIZE_TOKENS) {
            Logger.warning(
                `Position size (${remaining.toFixed(2)} tokens) too small to merge - skipping`
            );
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
            return;
        }

        let retry = 0;
        let abortDueToFunds = false;
        while (remaining > 0 && retry < RETRY_LIMIT) {
            const orderBook = await clobClient.getOrderBook(trade.asset);
            if (!orderBook.bids || orderBook.bids.length === 0) {
                Logger.warning('No bids available in order book');
                await UserActivity.updateOne({ _id: trade._id }, { bot: true });
                break;
            }

            const maxPriceBid = orderBook.bids.reduce((max, bid) => {
                return parseFloat(bid.price) > parseFloat(max.price) ? bid : max;
            }, orderBook.bids[0]);

            Logger.info(`Best bid: ${maxPriceBid.size} @ $${maxPriceBid.price}`);
            let order_arges;
            if (remaining <= parseFloat(maxPriceBid.size)) {
                order_arges = {
                    side: Side.SELL,
                    tokenID: my_position.asset,
                    amount: remaining,
                    price: parseFloat(maxPriceBid.price),
                };
            } else {
                order_arges = {
                    side: Side.SELL,
                    tokenID: my_position.asset,
                    amount: parseFloat(maxPriceBid.size),
                    price: parseFloat(maxPriceBid.price),
                };
            }
            // Order args logged internally
            const signedOrder = await clobClient.createMarketOrder(order_arges);
            const resp = await clobClient.postOrder(signedOrder, OrderType.FOK);
            if (resp.success === true) {
                retry = 0;
                Logger.orderResult(
                    true,
                    `Sold ${order_arges.amount} tokens at $${order_arges.price}`
                );
                remaining -= order_arges.amount;
            } else {
                const errorMessage = extractOrderError(resp);
                if (isInsufficientBalanceOrAllowanceError(errorMessage)) {
                    abortDueToFunds = true;
                    Logger.warning(
                        `Order rejected: ${errorMessage || 'Insufficient balance or allowance'}`
                    );
                    Logger.warning(
                        'Skipping remaining attempts. Top up funds or run `npm run check-allowance` before retrying.'
                    );
                    break;
                }
                retry += 1;
                Logger.warning(
                    `Order failed (attempt ${retry}/${RETRY_LIMIT})${errorMessage ? ` - ${errorMessage}` : ''}`
                );
            }
        }
        if (abortDueToFunds) {
            await UserActivity.updateOne(
                { _id: trade._id },
                { bot: true, botExcutedTime: RETRY_LIMIT }
            );
            return;
        }
        if (retry >= RETRY_LIMIT) {
            await UserActivity.updateOne({ _id: trade._id }, { bot: true, botExcutedTime: retry });
        } else {
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
        }
    } else if (condition === 'buy') {
        //Buy strategy
        Logger.info('Executing BUY strategy...');

        Logger.info(`Your balance: $${my_balance.toFixed(2)}`);
        Logger.info(`Trader bought: $${trade.usdcSize.toFixed(2)}`);
        const traderLabel = getTraderLabel(trade, userAddress);

        // Get current position value for position limit checks
        const currentPositionValue = my_position
            ? Number.isFinite(my_position.currentValue)
                ? my_position.currentValue
                : Number.isFinite(my_position.curPrice)
                    ? my_position.size * my_position.curPrice
                    : my_position.size * my_position.avgPrice
            : 0;

        const allocationPercent = ENV.TRADER_ALLOCATIONS?.[userAddress] ?? 100;
        const allocationFactor = Math.max(0, Math.min(allocationPercent, 100)) / 100;
        const usePortfolioAllocation =
            COPY_STRATEGY_CONFIG.strategy === CopyStrategy.PORTFOLIO && allocationFactor !== 1;
        const availableBalance = usePortfolioAllocation
            ? my_balance * allocationFactor
            : my_balance;
        const allocatedTotalCapital = usePortfolioAllocation
            ? my_total_capital * allocationFactor
            : my_total_capital;

        if (usePortfolioAllocation) {
            Logger.info(
                `Trader allocation: ${allocationPercent.toFixed(2)}% (effective capital $${allocatedTotalCapital.toFixed(2)})`
            );
        }

        // Use new copy strategy system
        const orderCalc = calculateOrderSize(
            COPY_STRATEGY_CONFIG,
            trade.usdcSize,
            availableBalance,
            currentPositionValue,
            {
                myTotalCapital: allocatedTotalCapital,
                traderTotalCapital: trader_total_capital,
                maxPositionCapital: my_total_capital,
                tradePrice: trade.price,
            }
        );

        // Log the calculation reasoning
        Logger.info(`📊 ${orderCalc.reasoning}`);
        const buyActionLabel = `Copying ${traderLabel} BUY $${orderCalc.finalAmount.toFixed(2)}`;
        if (orderCalc.finalAmount === 0) {
            Logger.info(`${buyActionLabel} (skipped)`);
        } else {
            Logger.info(buyActionLabel);
        }

        // Check if order should be executed
        if (orderCalc.finalAmount === 0) {
            Logger.warning(`❌ Cannot execute: ${orderCalc.reasoning}`);
            if (orderCalc.belowMinimum) {
                Logger.info(
                    `Skipping copy below minimum size ($${COPY_STRATEGY_CONFIG.minOrderSizeUSD.toFixed(2)})`
                );
                Logger.warning(`💡 Increase COPY_SIZE or wait for larger trades`);
            }
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
            return;
        }

        let remainingUsd = orderCalc.finalAmount;

        let retry = 0;
        let abortDueToFunds = false;
        let totalBoughtTokens = 0; // Track total tokens bought for this trade
        let totalBoughtUsd = 0; // Track total USD spent for this trade

        const rawLimitPrice = trade.price + PRICE_BUFFER_USD;
        const limitPrice = await clampLimitPrice(clobClient, trade.asset, rawLimitPrice);
        Logger.info(
            `Buy limit price: $${limitPrice.toFixed(4)} (trade $${trade.price.toFixed(4)} + $${PRICE_BUFFER_USD.toFixed(2)})`
        );

        const orderBook = await clobClient.getOrderBook(trade.asset);
        if (!orderBook.asks || orderBook.asks.length === 0) {
            Logger.warning('No asks available in order book; placing limit order only');
        } else {
            for (const ask of orderBook.asks) {
                const askPrice = parseFloat(ask.price);
                if (!Number.isFinite(askPrice)) {
                    continue;
                }
                if (askPrice > limitPrice) {
                    break;
                }
                if (remainingUsd < MIN_ORDER_SIZE_USD || retry >= RETRY_LIMIT || abortDueToFunds) {
                    break;
                }

                const askSize = parseFloat(ask.size);
                if (!Number.isFinite(askSize) || askSize <= 0) {
                    continue;
                }

                const levelUsd = askSize * askPrice;
                if (levelUsd < MIN_ORDER_SIZE_USD) {
                    continue;
                }

                const orderUsd = Math.min(remainingUsd, levelUsd);
                if (orderUsd < MIN_ORDER_SIZE_USD) {
                    continue;
                }

                const orderArgs = {
                    side: Side.BUY,
                    tokenID: trade.asset,
                    amount: orderUsd,
                    price: askPrice,
                };

                Logger.info(`Taking liquidity: $${orderUsd.toFixed(2)} @ $${askPrice.toFixed(4)}`);
                const signedOrder = await clobClient.createMarketOrder(orderArgs);
                const resp = await clobClient.postOrder(signedOrder, OrderType.FOK);
                if (resp.success === true) {
                    retry = 0;
                    const tokensBought = orderArgs.amount / orderArgs.price;
                    totalBoughtTokens += tokensBought;
                    totalBoughtUsd += orderArgs.amount;
                    Logger.orderResult(
                        true,
                        `Bought $${orderArgs.amount.toFixed(2)} at $${orderArgs.price} (${tokensBought.toFixed(2)} tokens)`
                    );
                    remainingUsd -= orderArgs.amount;
                } else {
                    const errorMessage = extractOrderError(resp);
                    if (isInsufficientBalanceOrAllowanceError(errorMessage)) {
                        abortDueToFunds = true;
                        Logger.warning(
                            `Order rejected: ${errorMessage || 'Insufficient balance or allowance'}`
                        );
                        Logger.warning(
                            'Skipping remaining attempts. Top up funds or run `npm run check-allowance` before retrying.'
                        );
                        break;
                    }
                    retry += 1;
                    Logger.warning(
                        `Order failed (attempt ${retry}/${RETRY_LIMIT})${errorMessage ? ` - ${errorMessage}` : ''}`
                    );
                }
            }
        }

        if (!abortDueToFunds && retry < RETRY_LIMIT && remainingUsd >= MIN_ORDER_SIZE_USD) {
            const limitSizeTokens = remainingUsd / limitPrice;
            const limitOrderArgs = {
                side: Side.BUY,
                tokenID: trade.asset,
                size: limitSizeTokens,
                price: limitPrice,
            };

            Logger.info(
                `Placing limit buy: ${limitSizeTokens.toFixed(2)} tokens @ $${limitPrice.toFixed(4)} (GTC, cancel in 1h)`
            );
            try {
                const signedLimitOrder = await clobClient.createOrder(limitOrderArgs);
                const resp = await clobClient.postOrder(signedLimitOrder, OrderType.GTC);
                if (resp.success === true) {
                    const orderId = getOrderIdFromResponse(resp);
                    if (orderId) {
                        scheduleLimitOrderCancel(clobClient, orderId);
                    } else {
                        Logger.warning('Limit order placed without order ID; cancel skipped');
                    }
                    Logger.success(
                        `Limit buy placed at $${limitPrice.toFixed(4)} (cancel scheduled in 1h)`
                    );
                } else {
                    const errorMessage = extractOrderError(resp);
                    Logger.warning(
                        `Limit order failed${errorMessage ? ` - ${errorMessage}` : ''}`
                    );
                }
            } catch (error) {
                Logger.warning(`Limit order error: ${error}`);
            }
        }

        const updatePayload: Record<string, unknown> = {
            bot: true,
            botPlacedAtMs: Date.now(),
            botCopyUsd: orderCalc.finalAmount,
        };
        if (totalBoughtTokens > 0) {
            updatePayload.myBoughtSize = totalBoughtTokens;
            updatePayload.myBoughtUsd = totalBoughtUsd;
        }
        if (abortDueToFunds) {
            updatePayload.botExcutedTime = RETRY_LIMIT;
        } else if (retry >= RETRY_LIMIT) {
            updatePayload.botExcutedTime = retry;
        }

        await UserActivity.updateOne({ _id: trade._id }, updatePayload);

        // Log the tracked purchase for later sell reference
        if (totalBoughtTokens > 0) {
            Logger.info(
                `📝 Tracked purchase: ${totalBoughtTokens.toFixed(2)} tokens for future sell calculations`
            );
        }
    } else if (condition === 'sell') {
        //Sell strategy
        Logger.info('Executing SELL strategy...');
        const traderLabel = getTraderLabel(trade, userAddress);
        let remaining = 0;
        if (!my_position) {
            Logger.warning('No position to sell');
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
            return;
        }

        // Get all previous BUY trades for this asset to calculate total bought
        const previousBuys = await UserActivity.find({
            asset: trade.asset,
            conditionId: trade.conditionId,
            side: 'BUY',
            bot: true,
            myBoughtSize: { $exists: true, $gt: 0 },
        }).exec();

        const totalBoughtTokens = previousBuys.reduce(
            (sum, buy) => sum + (buy.myBoughtSize || 0),
            0
        );
        let usedEstimatedCost = false;
        const totalBoughtUsd = previousBuys.reduce((sum, buy) => {
            if (typeof buy.myBoughtUsd === 'number' && Number.isFinite(buy.myBoughtUsd)) {
                return sum + buy.myBoughtUsd;
            }
            const estimatedUsd = (buy.myBoughtSize || 0) * (buy.price || 0);
            if (estimatedUsd > 0) {
                usedEstimatedCost = true;
                return sum + estimatedUsd;
            }
            return sum;
        }, 0);


        if (totalBoughtTokens > 0) {
            Logger.info(
                `Found ${previousBuys.length} previous purchases: ${totalBoughtTokens.toFixed(2)} tokens bought`
            );
        }
        if (usedEstimatedCost) {
            Logger.warning(
                'Some tracked buys are missing cost basis; using estimated cost for performance calculations.'
            );
        }

        if (!user_position) {
            // Trader sold entire position - we sell entire position too
            remaining = my_position.size;
            Logger.info(
                `Trader closed entire position → Selling all your ${remaining.toFixed(2)} tokens`
            );
        } else {
            // Calculate the % of position the trader is selling
            const trader_sell_percent = trade.size / (user_position.size + trade.size);
            const trader_position_before = user_position.size + trade.size;

            Logger.info(
                `Position comparison: Trader has ${trader_position_before.toFixed(2)} tokens, You have ${my_position.size.toFixed(2)} tokens`
            );
            Logger.info(
                `Trader selling: ${trade.size.toFixed(2)} tokens (${(trader_sell_percent * 100).toFixed(2)}% of their position)`
            );

            // Use tracked bought tokens if available, otherwise fallback to current position
            let baseSellSize;
            if (totalBoughtTokens > 0) {
                baseSellSize = totalBoughtTokens * trader_sell_percent;
                Logger.info(
                    `Calculating from tracked purchases: ${totalBoughtTokens.toFixed(2)} × ${(trader_sell_percent * 100).toFixed(2)}% = ${baseSellSize.toFixed(2)} tokens`
                );
            } else {
                baseSellSize = my_position.size * trader_sell_percent;
                Logger.warning(
                    `No tracked purchases found, using current position: ${my_position.size.toFixed(2)} × ${(trader_sell_percent * 100).toFixed(2)}% = ${baseSellSize.toFixed(2)} tokens`
                );
            }

            // Apply tiered or single multiplier based on trader's order size (symmetrical with BUY logic)
            const multiplier = getTradeMultiplier(COPY_STRATEGY_CONFIG, trade.usdcSize);
            remaining = baseSellSize * multiplier;

            if (multiplier !== 1.0) {
                Logger.info(
                    `Applying ${multiplier}x multiplier (based on trader's $${trade.usdcSize.toFixed(2)} order): ${baseSellSize.toFixed(2)} → ${remaining.toFixed(2)} tokens`
                );
            }
        }

        // Check minimum order size
        if (remaining < MIN_ORDER_SIZE_TOKENS) {
            Logger.warning(
                `❌ Cannot execute: Sell amount ${remaining.toFixed(2)} tokens below minimum (${MIN_ORDER_SIZE_TOKENS} token)`
            );
            Logger.warning(`💡 This happens when position sizes are too small or mismatched`);
            Logger.info(`Copying ${traderLabel} SELL ${remaining.toFixed(2)} tokens (skipped)`);
            await UserActivity.updateOne({ _id: trade._id }, { bot: true });
            return;
        }

        // Cap sell amount to available position size
        if (remaining > my_position.size) {
            Logger.warning(
                `⚠️  Calculated sell ${remaining.toFixed(2)} tokens > Your position ${my_position.size.toFixed(2)} tokens`
            );
            Logger.warning(`Capping to maximum available: ${my_position.size.toFixed(2)} tokens`);
            remaining = my_position.size;
        }

        Logger.info(`Copying ${traderLabel} SELL ${remaining.toFixed(2)} tokens`);
        const targetSellTokens = remaining;
        let retry = 0;
        let abortDueToFunds = false;
        let totalSoldTokens = 0; // Track total tokens sold
        let totalSoldUsd = 0; // Track total USD received from sells
        const rawLimitPrice = trade.price - PRICE_BUFFER_USD;
        const limitPrice = await clampLimitPrice(clobClient, trade.asset, rawLimitPrice);
        Logger.info(
            `Sell limit price: $${limitPrice.toFixed(4)} (trade $${trade.price.toFixed(4)} - $${PRICE_BUFFER_USD.toFixed(2)})`
        );

        const orderBook = await clobClient.getOrderBook(trade.asset);
        if (!orderBook.bids || orderBook.bids.length === 0) {
            Logger.warning('No bids available in order book; placing limit order only');
        } else {
            for (const bid of orderBook.bids) {
                const bidPrice = parseFloat(bid.price);
                if (!Number.isFinite(bidPrice)) {
                    continue;
                }
                if (bidPrice < limitPrice) {
                    break;
                }
                if (remaining < MIN_ORDER_SIZE_TOKENS || retry >= RETRY_LIMIT || abortDueToFunds) {
                    break;
                }

                const bidSize = parseFloat(bid.size);
                if (!Number.isFinite(bidSize) || bidSize <= 0) {
                    continue;
                }

                const sellAmount = Math.min(remaining, bidSize);
                if (sellAmount < MIN_ORDER_SIZE_TOKENS) {
                    continue;
                }

                const orderArgs = {
                    side: Side.SELL,
                    tokenID: trade.asset,
                    amount: sellAmount,
                    price: bidPrice,
                };
                Logger.info(
                    `Taking liquidity: ${sellAmount.toFixed(2)} tokens @ $${bidPrice.toFixed(4)}`
                );
                const signedOrder = await clobClient.createMarketOrder(orderArgs);
                const resp = await clobClient.postOrder(signedOrder, OrderType.FOK);
                if (resp.success === true) {
                    retry = 0;
                    totalSoldTokens += orderArgs.amount;
                    totalSoldUsd += orderArgs.amount * orderArgs.price;
                    Logger.orderResult(
                        true,
                        `Sold ${orderArgs.amount} tokens at $${orderArgs.price}`
                    );
                    remaining -= orderArgs.amount;
                } else {
                    const errorMessage = extractOrderError(resp);
                    if (isInsufficientBalanceOrAllowanceError(errorMessage)) {
                        abortDueToFunds = true;
                        Logger.warning(
                            `Order rejected: ${errorMessage || 'Insufficient balance or allowance'}`
                        );
                        Logger.warning(
                            'Skipping remaining attempts. Top up funds or run `npm run check-allowance` before retrying.'
                        );
                        break;
                    }
                    retry += 1;
                    Logger.warning(
                        `Order failed (attempt ${retry}/${RETRY_LIMIT})${errorMessage ? ` - ${errorMessage}` : ''}`
                    );
                }
            }
        }

        if (!abortDueToFunds && retry < RETRY_LIMIT && remaining >= MIN_ORDER_SIZE_TOKENS) {
            const limitOrderArgs = {
                side: Side.SELL,
                tokenID: trade.asset,
                size: remaining,
                price: limitPrice,
            };

            Logger.info(
                `Placing limit sell: ${remaining.toFixed(2)} tokens @ $${limitPrice.toFixed(4)} (GTC, cancel in 1h)`
            );
            try {
                const signedLimitOrder = await clobClient.createOrder(limitOrderArgs);
                const resp = await clobClient.postOrder(signedLimitOrder, OrderType.GTC);
                if (resp.success === true) {
                    const orderId = getOrderIdFromResponse(resp);
                    if (orderId) {
                        scheduleLimitOrderCancel(clobClient, orderId);
                    } else {
                        Logger.warning('Limit order placed without order ID; cancel skipped');
                    }
                    Logger.success(
                        `Limit sell placed at $${limitPrice.toFixed(4)} (cancel scheduled in 1h)`
                    );
                } else {
                    const errorMessage = extractOrderError(resp);
                    Logger.warning(
                        `Limit order failed${errorMessage ? ` - ${errorMessage}` : ''}`
                    );
                }
            } catch (error) {
                Logger.warning(`Limit order error: ${error}`);
            }
        }

        let sellPercentage = 0;
        let soldCostUsd: number | undefined;
        let realizedPnlUsd: number | undefined;

        if (totalSoldTokens > 0 && totalBoughtTokens > 0) {
            sellPercentage = Math.min(1, totalSoldTokens / totalBoughtTokens);
            if (totalBoughtUsd > 0) {
                soldCostUsd = totalBoughtUsd * sellPercentage;
                realizedPnlUsd = totalSoldUsd - soldCostUsd;
            }
        }

        // Update tracked purchases after successful sell
        if (totalSoldTokens > 0 && totalBoughtTokens > 0) {
            if (sellPercentage >= 0.99) {
                // Sold essentially all tracked tokens - clear tracking
                await UserActivity.updateMany(
                    {
                        asset: trade.asset,
                        conditionId: trade.conditionId,
                        side: 'BUY',
                        bot: true,
                        myBoughtSize: { $exists: true, $gt: 0 },
                    },
                    { $set: { myBoughtSize: 0, myBoughtUsd: 0 } }
                );
                Logger.info(
                    `🧹 Cleared purchase tracking (sold ${(sellPercentage * 100).toFixed(1)}% of position)`
                );
            } else {
                // Partial sell - reduce tracked purchases proportionally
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
                Logger.info(
                    `📝 Updated purchase tracking (sold ${(sellPercentage * 100).toFixed(1)}% of tracked position)`
                );
            }
        }

        const updatePayload: Record<string, unknown> = {
            bot: true,
            botPlacedAtMs: Date.now(),
            botCopyTokens: targetSellTokens,
        };
        if (totalSoldTokens > 0) {
            updatePayload.mySoldSize = totalSoldTokens;
            updatePayload.mySoldUsd = totalSoldUsd;
            if (typeof soldCostUsd === 'number' && Number.isFinite(soldCostUsd)) {
                updatePayload.mySoldCostUsd = soldCostUsd;
                updatePayload.myRealizedPnlUsd = realizedPnlUsd;
            }
        }

        if (abortDueToFunds) {
            updatePayload.botExcutedTime = RETRY_LIMIT;
            await UserActivity.updateOne({ _id: trade._id }, updatePayload);
            return;
        }
        if (retry >= RETRY_LIMIT) {
            updatePayload.botExcutedTime = retry;
        }
        await UserActivity.updateOne({ _id: trade._id }, updatePayload);
    } else {
        Logger.error(`Unknown condition: ${condition}`);
    }
};

export default postOrder;

