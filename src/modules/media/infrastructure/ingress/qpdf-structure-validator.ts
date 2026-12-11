import { spawn } from 'node:child_process';

import type { MediaRandomAccessFile } from '../../application/interfaces/media-source-ingress.port';

const LAUNCHER = '/usr/local/libexec/media-qpdf/qpdf-sandbox';
const DIAGNOSTIC_BYTES = 16 * 1024;
const HEADER_BYTES = 16;
const TAIL_BYTES = 8192;
const PDF_HEADER = /^%PDF-(?:1\.[0-7]|2\.0)(?:\r\n|\r|\n)/u;
const PDF_END = /[\r\n]startxref(?:\r\n|[\r\n])[0-9]+(?:\r\n|[\r\n])%%EOF[\t\n\f\r ]*$/u;

type QpdfOperation = 'check' | 'is-encrypted';

interface DiagnosticBudget {
  remaining: number;
}

interface QpdfResult {
  readonly code: number;
  readonly diagnosticBytes: number;
}

export interface PdfFileStructureValidator {
  accepts(readOnlyFd: number, signal: AbortSignal): Promise<boolean>;
}

/** The bounded envelope only fixes lexical admission; QPDF validates the document structure. */
export async function hasPdfEnvelope(file: MediaRandomAccessFile): Promise<boolean> {
  const header = await file.read(0, Math.min(HEADER_BYTES, file.byteLength));
  if (!PDF_HEADER.test(header.toString('latin1'))) return false;
  const length = Math.min(file.byteLength, TAIL_BYTES);
  const tail = await file.read(file.byteLength - length, length);
  return PDF_END.test(tail.toString('latin1'));
}

export class QpdfStructureValidator implements PdfFileStructureValidator {
  public async accepts(readOnlyFd: number, signal: AbortSignal): Promise<boolean> {
    const budget: DiagnosticBudget = { remaining: DIAGNOSTIC_BYTES };
    const check = await runQpdf('check', readOnlyFd, signal, budget);
    if (check.code === 2 || check.code === 3) return false;
    if (check.code !== 0) throw unavailable();

    const encryption = await runQpdf('is-encrypted', readOnlyFd, signal, budget);
    if (encryption.code === 0) return false;
    // QPDF also uses exit 2 for errors. Its unencrypted result is silent.
    if (encryption.code !== 2 || encryption.diagnosticBytes !== 0) throw unavailable();
    return true;
  }
}

function runQpdf(
  operation: QpdfOperation,
  readOnlyFd: number,
  signal: AbortSignal,
  budget: DiagnosticBudget,
): Promise<QpdfResult> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(unavailable());
      return;
    }

    const child = spawn(LAUNCHER, [operation], {
      cwd: '/',
      env: {},
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', readOnlyFd],
    });
    const initialBudget = budget.remaining;
    let stopped = false;
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      child.kill('SIGKILL');
    };
    const count = (chunk: Buffer): void => {
      if (stopped) return;
      budget.remaining -= chunk.length;
      if (budget.remaining < 0) stop();
    };
    child.on('error', stop);
    child.stdout?.on('data', count);
    child.stdout?.on('error', stop);
    child.stderr?.on('data', count);
    child.stderr?.on('error', stop);
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || stopped || exitSignal !== null || code === null) {
        reject(unavailable());
        return;
      }
      resolve({ code, diagnosticBytes: initialBudget - budget.remaining });
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted || child.stdout === null || child.stderr === null) stop();
  });
}

function unavailable(): Error {
  return new Error('PDF validation unavailable');
}
