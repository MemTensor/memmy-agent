// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest';
import { deliverTeachRecordingFinish, dispatchTeachRecordingFinished,
  pendingTeachRecordingFinish, resetTeachRecordingFinishQueueForTests,
  type TeachRecordingFinished } from '../teach-recording-finished.js';

const id = 'd6a73f6e-1ddb-4568-8cb1-47a3cd5006aa';
const finished = (source: TeachRecordingFinished['source'] = 'control'): TeachRecordingFinished => ({
  id, conversationId: 'websocket:original-chat', state: 'finalizing',
  endReason: 'recording_controls_stopped', eventCount: 2, source
});

beforeEach(() => resetTeachRecordingFinishQueueForTests());

it('keeps a finished recording for its original chat on this device until the server accepts it', async () => {
  dispatchTeachRecordingFinished(finished(), '录制结束，生成技能');
  expect(pendingTeachRecordingFinish('other-chat')).toBeNull();
  const pending = pendingTeachRecordingFinish('original-chat')!;
  const send = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await deliverTeachRecordingFinish(pending, send)).toBe(false);
  expect(pendingTeachRecordingFinish('original-chat')?.id).toBe(id);
  expect(await deliverTeachRecordingFinish(pending, send)).toBe(true);
  expect(send.mock.calls).toEqual([['录制结束，生成技能', id], ['录制结束，生成技能', id]]);
  expect(pendingTeachRecordingFinish('original-chat')).toBeNull();
  dispatchTeachRecordingFinished({ ...finished(), state: 'failed', endReason: 'capture_failed' },
    '录制中断，检查原因和已录内容');
  expect(pendingTeachRecordingFinish('original-chat')).toBeNull();
});

it('recovers a pending finish after a renderer module reload', async () => {
  dispatchTeachRecordingFinished(finished('limit'), '录制结束，生成技能');
  vi.resetModules();
  const fresh = await import('../teach-recording-finished.js');
  expect(fresh.pendingTeachRecordingFinish('original-chat')?.prompt).toBe('录制结束，生成技能');
});

it('does not queue chat-owned stops or failed starts', () => {
  dispatchTeachRecordingFinished(finished('conversation'), '录制结束，生成技能');
  dispatchTeachRecordingFinished({ ...finished(), state: 'failed', endReason: 'start_failed' }, 'bad');
  expect(pendingTeachRecordingFinish('original-chat')).toBeNull();
});

it('withholds native acknowledgement until a pending finish can be stored durably', () => {
  const write = vi.spyOn(window.localStorage, 'setItem').mockImplementationOnce(() => { throw new Error('quota'); });
  try {
    expect(dispatchTeachRecordingFinished(finished(), '录制结束，生成技能')).toBe(false);
    expect(pendingTeachRecordingFinish('original-chat')?.id).toBe(id);
    expect(dispatchTeachRecordingFinished(finished(), '录制结束，生成技能')).toBe(true);
    expect(pendingTeachRecordingFinish('original-chat')?.id).toBe(id);
  } finally { write.mockRestore(); }
});
