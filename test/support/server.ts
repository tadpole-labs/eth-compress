import http from 'node:http';
import * as u from './utils.ts';

function log(arrow: '→' | '←', testCase: string, body: Buffer) {
  if (body.length)
    console.log(`${arrow} [${testCase}] ${body.length < 500 ? body : `${body.length} bytes`}`);
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, u.CORS_HEADERS).end();
    return;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const body = Buffer.concat(chunks);
  const testCase = u.getTestCaseName(body);
  log('→', testCase, body);

  const endpoint = u.getNextEndpoint();
  console.log(`   Using endpoint: ${endpoint}`);

  try {
    const upstream = await fetch(endpoint, {
      method: req.method,
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    const responseBody = Buffer.from(await upstream.arrayBuffer());
    log('←', testCase, responseBody);
    res.writeHead(upstream.status, {
      ...u.CORS_HEADERS,
      'Content-Type': upstream.headers.get('content-type') || 'application/json',
    });
    res.end(responseBody);
  } catch (err: any) {
    console.error('Proxy error:', err);
    res.writeHead(502, { ...u.CORS_HEADERS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
  }
});

server.listen(u.PROXY_PORT, () => {
  console.log(`Proxy server running at ${u.PROXY_URL} → ${u.RPC_ENDPOINTS.join(', ')}`);
});
