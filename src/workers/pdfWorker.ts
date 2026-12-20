import { parentPort, workerData } from 'worker_threads';
import { validatePdfContent } from '../validation/pdf';

interface PdfWorkerData {
  buffer: Uint8Array;
}

const data = workerData as PdfWorkerData;
const buffer = Buffer.from(data.buffer.buffer, data.buffer.byteOffset, data.buffer.byteLength);

validatePdfContent(buffer)
  .then((result) => parentPort?.postMessage(result))
  .catch(() => parentPort?.postMessage({ ok: false, message: 'PDF could not be parsed' }));
