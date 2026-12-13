import type { Context } from 'hono';
import { FieldCrypto } from './lib/crypto';
import { now, type AppVars, type Env } from './env';
import { insertStmt } from './lib/db';
import { uuidv7 } from './lib/id';

export type AppEnv = { Bindings: Env; Variables: AppVars & { mfa: boolean } };
export type Ctx = Context<AppEnv>;

const cryptoCache = new WeakMap<object, FieldCrypto>();

export function fieldCrypto(env: Env): FieldCrypto {
  let fc = cryptoCache.get(env);
  if (!fc) {
    fc = new FieldCrypto(env);
    cryptoCache.set(env, fc);
  }
  return fc;
}

export function svc(c: Ctx) {
  return {
    db: c.env.DB,
    fc: fieldCrypto(c.env),
    agentId: c.get('agentId'),
    now: now(c.env),
    env: c.env,
  };
}

export async function audit(db: D1Database, opts: { agentId: string | null; actor: string; action: string; entity?: string; entityId?: string; detail?: unknown; ip?: string | null; now: Date }) {
  await insertStmt(db, 'audit_log', {
    id: uuidv7(),
    agent_id: opts.agentId,
    actor: opts.actor,
    action: opts.action,
    entity: opts.entity ?? null,
    entity_id: opts.entityId ?? null,
    detail: opts.detail === undefined ? null : JSON.stringify(opts.detail),
    ip: opts.ip ?? null,
    at: opts.now.toISOString(),
  }).run();
}
