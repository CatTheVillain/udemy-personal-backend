import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import type { Nullable } from '#shared/types/absence.types';

import { QpdfStructureValidator } from './qpdf-structure-validator';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

const spawnProcess = jest.mocked(spawn);
const LAUNCHER = '/usr/local/libexec/media-qpdf/qpdf-sandbox';
const STAGED_FD = 43;
const MAX_DIAGNOSTIC_BYTES = 16 * 1024;

class ControlledChild extends EventEmitter {
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly kill = jest.fn((_signal?: NodeJS.Signals): boolean => true);

  public close(code: Nullable<number>, signal: Nullable<NodeJS.Signals> = null): void {
    this.emit('exit', code, signal);
    this.closeStreams(code, signal);
  }

  public closeStreams(code: Nullable<number>, signal: Nullable<NodeJS.Signals>): void {
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, signal);
  }
}

describe('QPDF structure validator', () => {
  const validator = new QpdfStructureValidator();

  beforeEach(() => {
    spawnProcess.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('uses only fixed launcher modes and the read-only staging descriptor', async () => {
    jest.useFakeTimers();
    const structural = nextChild();
    const encryption = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    structural.close(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    encryption.close(2);
    await expect(result).resolves.toBe(true);

    for (const mode of ['check', 'is-encrypted']) {
      const index = mode === 'check' ? 0 : 1;
      const launch = spawnProcess.mock.calls[index];
      expect(launch?.slice(0, 2)).toEqual([LAUNCHER, [mode]]);
      const options = launch?.[2];
      expect(options?.stdio).toEqual(['ignore', 'pipe', 'pipe', STAGED_FD]);
      expect(options?.shell ?? false).toBe(false);
      expect(options?.env).toEqual({});
    }
  });

  it.each([2, 3])('rejects a document when strict structural check exits %s', async (code) => {
    const structural = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    structural.close(code);
    await expect(result).resolves.toBe(false);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('rejects an encrypted document even when its strict check succeeds', async () => {
    jest.useFakeTimers();
    const structural = nextChild();
    const probe = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    structural.close(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    probe.close(0);
    await expect(result).resolves.toBe(false);
  });

  it.each([3, 125])(
    'treats an unexpected encryption probe exit %s as unavailable',
    async (code) => {
      jest.useFakeTimers();
      const structural = nextChild();
      const probe = nextChild();
      const result = validator.accepts(STAGED_FD, new AbortController().signal);
      structural.close(0);
      await jest.advanceTimersByTimeAsync(0);
      probe.close(code);
      await expect(result).rejects.toThrow();
    },
  );

  it.each(['stdout', 'stderr'] as const)(
    'requires a silent encryption probe before accepting exit 2 (%s)',
    async (pipe) => {
      jest.useFakeTimers();
      const structural = nextChild();
      const probe = nextChild();
      const result = validator.accepts(STAGED_FD, new AbortController().signal);
      structural.close(0);
      await jest.advanceTimersByTimeAsync(0);
      probe[pipe].write(Buffer.from('Synthetic diagnostic'));
      probe.close(2);
      await expect(result).rejects.toThrow();
    },
  );

  it('treats sandbox setup failure as unavailability and never starts the encryption probe', async () => {
    const structural = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    structural.close(125);
    await expect(result).rejects.toThrow();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('treats a synchronous spawn failure as unavailability', async () => {
    spawnProcess.mockImplementationOnce(() => {
      throw new Error('Synthetic spawn failure');
    });
    await expect(validator.accepts(STAGED_FD, new AbortController().signal)).rejects.toThrow();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('treats a child error as unavailability and starts no second process', async () => {
    const structural = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    structural.emit('error', new Error('Synthetic child error'));
    structural.close(-2);
    await expect(result).rejects.toThrow();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('treats externally signaled termination as unavailability', async () => {
    const structural = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    structural.close(null, 'SIGTERM');
    await expect(result).rejects.toThrow();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('bounds combined stdout and stderr diagnostics and waits for the killed child to close', async () => {
    jest.useFakeTimers();
    const structural = nextChild();
    let settled = false;
    const result = validator.accepts(STAGED_FD, new AbortController().signal).finally(() => {
      settled = true;
    });
    const refusal = expect(result).rejects.toThrow();
    structural.stdout.write(Buffer.alloc(MAX_DIAGNOSTIC_BYTES / 2));
    structural.stderr.write(Buffer.alloc(MAX_DIAGNOSTIC_BYTES / 2));
    expect(structural.kill).not.toHaveBeenCalled();

    structural.stderr.write(Buffer.from('x'));
    expect(structural.kill).toHaveBeenCalledTimes(1);
    expect(structural.kill).toHaveBeenCalledWith('SIGKILL');
    structural.emit('exit', null, 'SIGKILL');
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    structural.closeStreams(null, 'SIGKILL');
    await refusal;
    expect(spawnProcess).toHaveBeenCalledTimes(1);
  });

  it('keeps the diagnostic budget consumed by the first child for the second child', async () => {
    jest.useFakeTimers();
    const structural = nextChild();
    const probe = nextChild();
    const result = validator.accepts(STAGED_FD, new AbortController().signal);
    const refusal = expect(result).rejects.toThrow();
    structural.stdout.write(Buffer.alloc(MAX_DIAGNOSTIC_BYTES - 1));
    structural.close(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    probe.stderr.write(Buffer.from('x'));
    expect(probe.kill).not.toHaveBeenCalled();
    probe.stderr.write(Buffer.from('y'));
    expect(probe.kill).toHaveBeenCalledTimes(1);
    expect(probe.kill).toHaveBeenCalledWith('SIGKILL');
    probe.close(null, 'SIGKILL');
    await refusal;
  });

  it('enforces a single validator deadline across both child processes', async () => {
    jest.useFakeTimers();
    const structural = nextChild();
    const probe = nextChild();
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), 15_000);
    let settled = false;
    const result = validator.accepts(STAGED_FD, deadline.signal).finally(() => {
      settled = true;
    });
    const refusal = expect(result).rejects.toThrow();
    await jest.advanceTimersByTimeAsync(14_999);
    structural.close(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(probe.kill).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(structural.kill).not.toHaveBeenCalled();
    expect(probe.kill).toHaveBeenCalledTimes(1);
    expect(probe.kill).toHaveBeenCalledWith('SIGKILL');
    expect(settled).toBe(false);
    probe.close(null, 'SIGKILL');
    await refusal;
  });

  it('starts no child when the caller deadline has already elapsed', async () => {
    const deadline = new AbortController();
    deadline.abort();
    await expect(validator.accepts(STAGED_FD, deadline.signal)).rejects.toThrow();
    expect(spawnProcess).not.toHaveBeenCalled();
  });
});

function nextChild(child = new ControlledChild()): ControlledChild {
  // The contract only needs the ChildProcess event emitter and these two pipes.
  spawnProcess.mockReturnValueOnce(child as unknown as ChildProcess);
  return child;
}
