import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spake2 } from '../src/main/spake2';

test('RFC 9382 Appendix B P-256 vector matches both public points and confirmation tags', () => {
  const w = 0x2ee57912099d31560b3a44b1184b9b4866e904c49d12ac5042c97dca461b1a5fn;
  const joiner = spake2('joiner', w, 0x43dd0fd7215bdcb482879fca3220c6a968e66d70b1356cac18bb26c84a78d729n);
  const host = spake2('host', w, 0xdcb60106f276b02606d8ef0a328c02e4b629f84f89786af5befb0bc75b6e66ben);
  assert.equal(joiner.point, '04a56fa807caaa53a4d28dbb9853b9815c61a411118a6fe516a8798434751470f9010153ac33d0d5f2047ffdb1a3e42c9b4e6be662766e1eeb4116988ede5f912c');
  assert.equal(host.point, '0406557e482bd03097ad0cbaa5df82115460d951e3451962f1eaf4367a420676d09857ccbc522686c83d1852abfa8ed6e4a1155cf8f1543ceca528afb591a1e0b7');
  const args = [Buffer.from('server'), Buffer.from('client'), Buffer.alloc(0)] as const;
  const tags = joiner.finish(host.point, ...args);
  assert.deepEqual(tags, host.finish(joiner.point, ...args));
  assert.deepEqual(tags, {
    joiner: '58ad4aa88e0b60d5061eb6b5dd93e80d9c4f00d127c65b3b35b1b5281fee38f0',
    host: 'd3e2e547f1ae04f2dbdbf0fc4b79f8ecff2dff314b5d32fe9fcef2fb26dc459b',
  });
});
