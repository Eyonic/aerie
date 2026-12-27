import { db } from '../lib/db.js';
import * as whisper from './whisper.js';

export async function transcribeSegment(jobId: string, key: string, audio: Buffer,
  authorize: () => void, transcribe = whisper.transcribeWithMetadata): Promise<{ text: string; language?: string } | null> {
  authorize();
  const saved = db.prepare('SELECT transcript,language FROM subtitle_segments WHERE job_id=? AND segment_key=?').get(jobId, key) as any;
  if (saved) return { text: saved.transcript, language: saved.language || undefined };
  for (let attempt = 0; attempt < 2; attempt++) {
    authorize();
    let result: Awaited<ReturnType<typeof transcribe>>;
    try { result = await transcribe(audio); } catch { continue; }
    authorize();
    const text = result.text.trim();
    db.prepare('INSERT OR REPLACE INTO subtitle_segments(job_id,segment_key,transcript,language) VALUES (?,?,?,?)')
      .run(jobId, key, text, result.language || null);
    return { text, language: result.language || undefined };
  }
  return null;
}
