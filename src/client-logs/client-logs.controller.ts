import { Body, Controller, HttpCode, Post, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { appendDailyLog } from '../common/visit-trace.util';

const MAX_REPORTS = 50;
const MAX_REPORT_CHARS = 4000;

/**
 * The mobile app keeps a record of every failed trip upload on the phone (error type,
 * upload %, size, network type, app version…) and sends them here once it can.
 * Written to logs/client/YYYY-MM-DD.log so we see the phone's side of the story.
 */
@Controller('client-logs')
export class ClientLogsController {
  @Post()
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  report(@Body() body: any, @Request() req) {
    const reports: unknown[] = Array.isArray(body?.reports) ? body.reports.slice(0, MAX_REPORTS) : [];
    for (const r of reports) {
      let report: unknown = r;
      const raw = JSON.stringify(r) ?? '';
      if (raw.length > MAX_REPORT_CHARS) report = { truncated: raw.slice(0, MAX_REPORT_CHARS) };
      appendDailyLog('client', 'client_report', {
        userId: req.user?.id,
        userEmail: req.user?.email,
        report,
      });
    }
    return { received: reports.length };
  }
}
