import { describe, expect, it, vi } from 'vitest';
const put = vi.hoisted(() => vi.fn(async () => ({ data: { success: true } })));
vi.mock('../frontend-vue/src/api/http', () => ({ default: { put } }));
import { conversationsApi } from '../frontend-vue/src/api/agent.js';

describe('conversation reset requests', () => {
  it('uses JSON bodies accepted by Fastify for both reset actions', async () => {
    await conversationsApi.restart(17, 'device');
    expect(put).toHaveBeenLastCalledWith('/api/v1/agent/conversations/17/restart', {}, { params: { device_code: 'device' } });
    await conversationsApi.resetDisqualified(17, 'device');
    expect(put).toHaveBeenLastCalledWith('/api/v1/agent/conversations/17/reset-disqualified', {}, { params: { device_code: 'device' } });
  });
});

