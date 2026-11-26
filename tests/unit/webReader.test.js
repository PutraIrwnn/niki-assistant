const test = require('node:test');
const assert = require('node:assert/strict');
const { readWebpageSummary, isPrivateIp } = require('../../src/assistant/utils/webReader');

test('isPrivateIp flags loopback, private ranges, CGNAT, and metadata IPs', () => {
    assert.equal(isPrivateIp('127.0.0.1'), true);
    assert.equal(isPrivateIp('10.0.0.5'), true);
    assert.equal(isPrivateIp('172.16.0.1'), true);
    assert.equal(isPrivateIp('192.168.1.1'), true);
    assert.equal(isPrivateIp('100.64.0.1'), true);
    assert.equal(isPrivateIp('169.254.169.254'), true);
    assert.equal(isPrivateIp('::1'), true);
    assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
    assert.equal(isPrivateIp('8.8.8.8'), false);
    assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
});

test('readWebpageSummary rejects non-http protocols, localhost, private DNS results, and private redirects', async () => {
    let fetchCalled = false;
    const mockFetch = async () => {
        fetchCalled = true;
        return new Response('ok', { status: 200 });
    };

    const ftpRes = await readWebpageSummary('ftp://example.com/file', { fetchImpl: mockFetch });
    assert.equal(ftpRes.ok, false);
    assert.equal(fetchCalled, false);

    const localRes = await readWebpageSummary('http://localhost:3000/admin', { fetchImpl: mockFetch });
    assert.equal(localRes.ok, false);
    assert.equal(fetchCalled, false);

    const dnsPrivRes = await readWebpageSummary('https://internal.example.com', {
        fetchImpl: mockFetch,
        lookupImpl: async () => [{ address: '10.1.2.3', family: 4 }]
    });
    assert.equal(dnsPrivRes.ok, false);
    assert.equal(fetchCalled, false);

    const redirectFetch = async () => ({
        status: 302,
        headers: new Map([['location', 'http://169.254.169.254/latest/meta-data/']])
    });
    const redirRes = await readWebpageSummary('https://public.example.com/go', {
        fetchImpl: redirectFetch,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });
    assert.equal(redirRes.ok, false);
});

test('readWebpageSummary extracts HTML title, meta description, and body excerpt safely', async () => {
    const html = `
        <html>
            <head>
                <title>Future Sustainability Leaders 2027</title>
                <meta name="description" content="Event registration portal for Y4S FSL.">
                <script>window.__secret = "ignore";</script>
            </head>
            <body>
                <main>
                    <h1>Registration Open</h1>
                    <p>Apply before 30 November 2026 to join Future Sustainability Leaders.</p>
                </main>
            </body>
        </html>
    `;

    const mockFetch = async () => ({
        status: 200,
        ok: true,
        headers: new Map([['content-type', 'text/html; charset=utf-8']]),
        text: async () => html
    });

    const res = await readWebpageSummary('https://masdar.my.site.com/y4sFslPortal/event-registration', {
        fetchImpl: mockFetch,
        lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });

    assert.equal(res.ok, true);
    assert.equal(res.title, 'Future Sustainability Leaders 2027');
    assert.equal(res.description, 'Event registration portal for Y4S FSL.');
    assert.match(res.excerpt, /Registration Open/);
    assert.match(res.excerpt, /30 November 2026/);
    assert.doesNotMatch(res.excerpt, /__secret/);
});
