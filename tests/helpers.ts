import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPair, exportJWK, SignJWT, type JSONWebKeySet, type KeyLike } from 'jose';

let privateKey: KeyLike | null = null;
let cachedJwks: JSONWebKeySet | null = null;

export async function getTestJwks(): Promise<JSONWebKeySet> {
  if (privateKey && cachedJwks) {
    return cachedJwks;
  }
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwk.kid = 'spaces-test-key';
  jwk.alg = 'RS256';
  jwk.use = 'sig';
  cachedJwks = { keys: [jwk] };
  return cachedJwks;
}

export async function createSpacesToken(userId: string): Promise<string> {
  await getTestJwks();
  return new SignJWT({
    sub: userId,
    sid: `sess_${userId.slice(0, 8)}`,
    email: `${userId}@nebron.com`,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'spaces-test-key' })
    .setIssuer('nebron-auth')
    .setAudience(['core', 'chat', 'voice', 'spaces'])
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey!);
}

export interface MockIntegrationServers {
  chatUrl: string;
  voiceUrl: string;
  chatCalls: Array<{ spaceId: string; channelId: string; name: string }>;
  voiceCalls: Array<{ spaceId: string; chId: string; userId: string }>;
  setChatDown: (down: boolean) => void;
  close: () => Promise<void>;
}

export async function startMockIntegrationServers(
  expectedInternalToken: string = process.env.INTERNAL_TOKEN || 'dev-internal-token-change-me'
): Promise<MockIntegrationServers> {
  const chatCalls: Array<{ spaceId: string; channelId: string; name: string }> = [];
  const voiceCalls: Array<{ spaceId: string; chId: string; userId: string }> = [];
  let chatDown = false;

  const chatServer = http.createServer((req, res) => {
    if (chatDown) {
      res.writeHead(503).end();
      return;
    }
    if (req.headers['x-internal-token'] !== expectedInternalToken) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'POST' && req.url === '/internal/channels') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        chatCalls.push(parsed);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            conversationId: crypto.randomUUID(),
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });

  const voiceServer = http.createServer((req, res) => {
    if (req.headers['x-internal-token'] !== expectedInternalToken) {
      res.writeHead(403).end();
      return;
    }
    const match = req.url?.match(/^\/internal\/spaces\/([^/]+)\/channels\/([^/]+)\/join$/);
    if (req.method === 'POST' && match) {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const spaceId = decodeURIComponent(match[1]);
        const chId = decodeURIComponent(match[2]);
        voiceCalls.push({ spaceId, chId, userId: parsed.userId });
        const roomName = `space_${spaceId}_channel_${chId}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            token: `lk_mock_${roomName}_${parsed.userId}`,
            roomName,
            room_name: roomName,
            livekitUrl: 'ws://localhost:7880',
          })
        );
      });
      return;
    }
    res.writeHead(404).end();
  });

  await Promise.all([
    new Promise<void>((resolve) => chatServer.listen(0, '127.0.0.1', resolve)),
    new Promise<void>((resolve) => voiceServer.listen(0, '127.0.0.1', resolve)),
  ]);

  const chatPort = (chatServer.address() as AddressInfo).port;
  const voicePort = (voiceServer.address() as AddressInfo).port;

  return {
    chatUrl: `http://127.0.0.1:${chatPort}`,
    voiceUrl: `http://127.0.0.1:${voicePort}`,
    chatCalls,
    voiceCalls,
    setChatDown: (down: boolean) => {
      chatDown = down;
    },
    close: async () => {
      await Promise.all([
        new Promise<void>((resolve) => chatServer.close(() => resolve())),
        new Promise<void>((resolve) => voiceServer.close(() => resolve())),
      ]);
    },
  };
}
