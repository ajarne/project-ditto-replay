// Only public market data is needed. No credentials, RPC endpoints or cross-host redirects.
export default async function fetchData(input: string): Promise<any[]> {
    const url = new URL(input);
    if (url.origin !== 'https://data-api.polymarket.com' || url.username || url.password ||
        !['/activity', '/positions'].includes(url.pathname)) throw new Error('Unexpected public data URL');
    const res = await fetch(url, {redirect: 'error', signal: AbortSignal.timeout(10000)});
    if (!res.ok) throw new Error('Public market data returned HTTP ' + res.status);
    const rows: unknown = await res.json();
    if (!Array.isArray(rows)) throw new Error('Expected market data rows');
    return rows.filter(r => r && typeof r === 'object' &&
        typeof r.asset === 'string' && typeof r.conditionId === 'string' &&
        Object.values(r).every(v => v === null || ['string','boolean','number'].includes(typeof v)) &&
        (url.pathname !== '/activity' || (typeof r.transactionHash === 'string' &&
            Number.isFinite(r.timestamp) && Number.isFinite(r.size) && Number.isFinite(r.usdcSize) &&
            Number.isFinite(r.price) && ['BUY','SELL'].includes(r.side))));
}
