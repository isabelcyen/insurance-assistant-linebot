import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            LINE_ASSISTANT_CHANNEL_SECRET: 'test-channel-secret',
            LINE_ASSISTANT_ACCESS_TOKEN: 'test-access-token',
            LINE_LOGIN_CHANNEL_ID: '1234567890',
            LIFF_URL: 'https://liff.line.me/test',
            // 測試用金鑰（32 bytes，全為 0x01／0x02），正式環境請用 `wrangler secret put`
            FIELD_KEYS: JSON.stringify({ '1': 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=' }),
            BLIND_INDEX_KEY: 'AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=',
            JWT_SECRET: 'test-jwt-secret-please-change',
            BOOTSTRAP_CODE: 'SETUP-1234',
          },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/setup.ts'],
    },
  };
});
