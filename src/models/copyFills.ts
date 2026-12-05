import mongoose, { Schema } from 'mongoose';

const copyFillSchema = new Schema({
    transactionHash: { type: String, required: true, unique: true },
    timestamp: { type: Number, required: false },
    side: { type: String, required: false },
    asset: { type: String, required: false },
    conditionId: { type: String, required: false },
    size: { type: Number, required: false },
    usdcSize: { type: Number, required: false },
    price: { type: Number, required: false },
    matched: { type: Boolean, required: false },
    matchedTrader: { type: String, required: false },
    matchedTradeId: { type: Schema.Types.ObjectId, required: false },
});

const getCopyFillModel = () => {
    const modelName = 'copy_fills';
    return mongoose.models[modelName] || mongoose.model(modelName, copyFillSchema, modelName);
};

export { getCopyFillModel };
