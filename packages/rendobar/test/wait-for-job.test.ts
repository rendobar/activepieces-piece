/// <reference types="vitest/globals" />
import { waitForJob } from '../src/lib/common/job';
import { stubApi } from './helpers';

const job = (terminal: boolean) => ({
  status: 200,
  body: { data: { id: 'job_1', type: 'ffmpeg', status: terminal ? 'complete' : 'running', terminal } },
});

afterEach(() => vi.restoreAllMocks());

describe('waitForJob', () => {
  it('lets the API hold each read and stops on terminal', async () => {
    // A job that runs about a minute: one 45 s hold that ends with the job still
    // running, then a second read that catches it finishing. Polling with a 5 s
    // back-off took 13 reads for the same job.
    const replies = [job(false), job(true)];
    const sent = stubApi(() => replies.shift() ?? new Error('unexpected extra request'));

    const finished = await waitForJob('rb_test_key', 'job_1', 300_000);

    expect(finished.terminal).toBe(true);
    expect(sent.map((s) => s.url)).toEqual([
      'https://api.rendobar.com/jobs/job_1?wait=45',
      'https://api.rendobar.com/jobs/job_1?wait=45',
    ]);
    for (const request of sent) {
      expect(request.timeout).toBeGreaterThan(45_000);
    }
  });

  it('reads once, without a hold, when there is no time to wait', async () => {
    const sent = stubApi(() => job(false));

    const result = await waitForJob('rb_test_key', 'job_1', 0);

    expect(result.terminal).toBe(false);
    expect(sent.map((s) => s.url)).toEqual(['https://api.rendobar.com/jobs/job_1']);
    expect(sent[0].timeout).toBeUndefined();
  });
});
