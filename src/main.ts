import mongoose from 'mongoose';
import monitor, {stopTradeMonitor} from './services/tradeMonitor';
import reconcile, {stopFillReconciler} from './services/fillReconciler';

async function main() {
    // Keep monitoring data separate from any historical live trading database.
    await mongoose.connect('mongodb://127.0.0.1:27017/ditto_public_monitor', {serverSelectionTimeoutMS: 5000});
    const stop = () => { stopTradeMonitor(); stopFillReconciler(); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try { await Promise.all([monitor(), reconcile()]); }
    finally { stop(); await mongoose.disconnect(); }
}
main().catch(() => { console.error('Monitor stopped. Check local MongoDB and public address settings.'); process.exitCode = 1; });
