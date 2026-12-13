import { now as envNow, type Env, type JobMessage } from '../env';
import { first } from '../lib/db';
import { transcribe } from '../lib/stt';
import { LineClient } from '../line/client';
import { onTranscribed } from '../line/assistant';
import { sendAllDigests } from './scheduled';
import { taipeiToday } from '../lib/time';

export async function handleQueue(batch: MessageBatch<JobMessage>, env: Env) {
  const line = new LineClient(env.LINE_ASSISTANT_ACCESS_TOKEN);
  for (const m of batch.messages) {
    try {
      const job = m.body;
      if (job.kind === 'transcribe') {
        const att = await first<{ storage_key: string; mime_type: string }>(env.DB, `SELECT storage_key, mime_type FROM attachment WHERE id = ? AND agent_id = ?`, job.attachmentId, job.agentId);
        let transcript: string | null = null;
        if (att) {
          const obj = await env.FILES.get(att.storage_key);
          if (obj) transcript = await transcribe({ url: env.STT_API_URL, key: env.STT_API_KEY, model: env.STT_MODEL }, await obj.arrayBuffer(), att.mime_type);
        }
        await onTranscribed(env, line, { lineUserId: job.lineUserId, agentId: job.agentId, attachmentId: job.attachmentId, transcript });
      } else if (job.kind === 'send_digest') {
        await sendAllDigests(env, job.date || taipeiToday(envNow(env)), line);
      }
      m.ack();
    } catch (e) {
      console.error('job failed', e);
      m.retry({ delaySeconds: 30 });
    }
  }
}
