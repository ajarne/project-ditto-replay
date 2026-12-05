export function address(input: string | undefined): string {
    if (!input || !/^0x[0-9a-f]{40}$/i.test(input)) throw new Error('Expected a public wallet address');
    return input.toLowerCase();
}

export const ENV = {
    USER_ADDRESSES: [...new Set((process.env.USER_ADDRESSES || '').split(',').map(s => address(s.trim())))],
    PROXY_WALLET: address(process.env.PROXY_WALLET),
    TOO_OLD_TIMESTAMP: Math.floor(Date.now() / 1000) - 86400,
    FETCH_INTERVAL: 10,
};
