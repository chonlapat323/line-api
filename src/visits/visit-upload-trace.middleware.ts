import { Injectable, NestMiddleware } from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';
import { visitTrace } from '../common/visit-trace.util';

/**
 * Logs a trip upload the moment it arrives — BEFORE multer starts reading the images —
 * and how the connection ended. The controller's own `request_received` only fires after
 * every image has been received, so an upload that dies half-way used to leave no trace.
 *
 * upload_started          → request reached the API (headers only)
 * upload_response_sent    → we answered (statusCode tells success / error)
 * upload_connection_closed→ the phone's connection dropped before we answered
 *
 * bytesReceived is approximate (socket counter delta, includes headers).
 */
@Injectable()
export class VisitUploadTraceMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction) {
    const startedAt = Date.now();
    const socket = req.socket;
    const bytesAtStart = socket?.bytesRead ?? 0;
    const h = req.headers;
    const base = {
      clientRequestId: h['x-client-request-id'],
      attempt: h['x-attempt'],
      appVersion: h['x-app-version'],
      contentLength: h['content-length'],
      ip: (h['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() || req.ip,
      userAgent: h['user-agent'],
    };
    visitTrace('upload_started', base);

    let logged = false;
    const finish = (how: 'response_sent' | 'connection_closed') => {
      if (logged) return;
      logged = true;
      visitTrace(`upload_${how}`, {
        ...base,
        durationMs: Date.now() - startedAt,
        bytesReceived: (socket?.bytesRead ?? 0) - bytesAtStart,
        statusCode: how === 'response_sent' ? res.statusCode : undefined,
      });
    };
    res.on('finish', () => finish('response_sent'));
    res.on('close', () => finish(res.writableFinished ? 'response_sent' : 'connection_closed'));
    next();
  }
}
