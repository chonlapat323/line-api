import { ConflictException, Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { LineService } from '../line/line.service';
import { GoogleService } from '../google/google.service';
import { calculateCommission, calcCommissionBase, classifyVisits } from './commission.utils';
import { visitTrace } from '../common/visit-trace.util';
import { ShopContactsService } from '../shop-contacts/shop-contacts.service';

@Injectable()
export class VisitsService {
  private readonly logger = new Logger(VisitsService.name);

  constructor(
    private prisma: PrismaService,
    private lineService: LineService,
    private googleService: GoogleService,
    private shopContactsService: ShopContactsService,
  ) {}

  async create(params: {
    userId: string;
    files: Express.Multer.File[];
    shopName: string;
    province: string;
    district: string;
    shopNote: string;
    shopPhone: string;
    latitude: number;
    longitude: number;
    tripType: string;
    customerType: string;
    visitType: string;
    result: string;
    details: string;
    orderAmount: number | null;
    userEmail: string;
    slipUrl?: string | null;
    slipStatus?: string | null;
    transRef?: string | null;
    confirmNewShop?: boolean;
    requestId?: string;
    clientRequestId?: string | null;
  }) {
    const requestId = params.requestId;
    const clientRequestId = params.clientRequestId || null;
    const appUrl = process.env.APP_URL || 'http://localhost:3002';
    const imageUrls = params.files.map((f) => `${appUrl}/uploads/line/${f.filename}`);

    // The app retries automatically when the connection drops. If the first attempt actually
    // reached us (only the answer got lost), answer the retry with the trip already saved
    // instead of creating it — and sending it to Sheets/LINE — a second time.
    if (clientRequestId) {
      const existing = await this.prisma.visitRecord.findUnique({ where: { clientRequestId } });
      if (existing) return this.duplicateResult(existing, params.userId, params.files, requestId);
    }

    let t = Date.now();
    visitTrace('db_insert_start', { requestId });
    let record: any;
    try {
      record = await (this.prisma.visitRecord.create as any)({
        data: {
          userId: params.userId,
          shopName: params.shopName,
          province: params.province,
          district: params.district || null,
          shopNote: params.shopNote || null,
          shopPhone: params.shopPhone || null,
          latitude: params.latitude,
          longitude: params.longitude,
          tripType: params.tripType || null,
          customerType: params.customerType,
          visitType: params.visitType || null,
          result: params.result || null,
          details: params.details || null,
          orderAmount: params.orderAmount ?? null,
          imageUrls,
          slipUrl: params.slipUrl ?? null,
          slipStatus: params.slipStatus ?? null,
          transRef: params.transRef ?? null,
          clientRequestId,
        },
      });
    } catch (e: any) {
      // Two attempts with the same id raced each other: the other one won, return its trip.
      if (clientRequestId && e?.code === 'P2002') {
        const existing = await this.prisma.visitRecord.findUnique({ where: { clientRequestId } });
        if (existing) return this.duplicateResult(existing, params.userId, params.files, requestId);
      }
      throw e;
    }
    visitTrace('db_insert_done', { requestId, durationMs: Date.now() - t, visitId: record.id });

    if (params.confirmNewShop) {
      t = Date.now();
      visitTrace('flowaccount_ensure_contact_start', { requestId });
      await this.shopContactsService.ensureContactExists(params.shopName);
      visitTrace('flowaccount_ensure_contact_done', { requestId, durationMs: Date.now() - t });
    }

    const tripMap: Record<string, string> = {
      plan: 'ตามแผน', off_plan: 'นอกแผน',
    };
    const missionMap: Record<string, string> = { tak: 'ทัก', dem: 'เดม', tel: 'โทร' };
    const resultMap: Record<string, string> = { buy: 'ซื้อ', no_buy: 'ไม่ซื้อ', not_found: 'ไม่พบ' };
    const customerLabel = params.customerType === 'new' ? 'ลูกค้าใหม่' : 'ลูกค้าเก่า';
    const locationLabel = params.district
      ? `${params.province} เขต${params.district}`
      : params.province;

    const noteParts = [
      locationLabel,
      params.tripType ? tripMap[params.tripType] : '',
      customerLabel,
      params.visitType ? missionMap[params.visitType] : '',
      params.result ? `ผล: ${resultMap[params.result]}` : '',
      params.details,
    ].filter(Boolean).join(' · ');

    // Map server image URLs by slot key for Sheet
    const slotKeys = ['front1', 'front2', 'inside1', 'inside2', 'line', 'xray', 'quotation'];
    const slotUrls: Record<string, string> = {};
    for (const file of params.files) {
      const slotKey = slotKeys.find((k) => file.originalname.startsWith(k + '-'));
      if (slotKey) slotUrls[slotKey] = `${appUrl}/uploads/line/${file.filename}`;
    }

    // Append row to Google Sheet
    const now = new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });
    const mapsUrl = params.latitude && params.longitude
      ? `https://maps.google.com/?q=${params.latitude},${params.longitude}`
      : '';
    t = Date.now();
    visitTrace('sheets_append_start', { requestId });
    try {
      const visitSheetSetting = await this.prisma.setting.findUnique({ where: { key: 'visit_sheet_id' } });
      const visitSheetId = visitSheetSetting?.value || process.env.GOOGLE_SHEET_ID || '';
      this.logger.log(`Google Sheets: using visit_sheet_id="${visitSheetId}" (from ${visitSheetSetting?.value ? 'DB' : 'env'})`);
      if (!visitSheetId) throw new Error('visit_sheet_id not configured');
      await this.googleService.appendToSheetById(
        visitSheetId,
        [
          now,
          params.userEmail,
          params.tripType ? tripMap[params.tripType] : '',
          params.visitType ? missionMap[params.visitType] : '',
          customerLabel,
          params.shopName,
          mapsUrl,
          params.province,
          params.district || '',
          params.result ? resultMap[params.result] : '',
          slotUrls['line'] || '',
          slotUrls['front1'] || '',
          slotUrls['inside1'] || '',
          params.details || '',
          slotUrls['xray'] || '',
        ],
        [
          'ประทับเวลา', 'ที่อยู่อีเมล', 'ทริป', 'ภารกิจ', 'ลูกค้า',
          'ชื่อร้าน', 'Link Google Maps', 'จังหวัด', '(*สำหรับกทม.)',
          'ผลตอบรับ', 'Line OA (1 รูป)', 'รูปหน้าร้าน (1รูป)', 'รูปในร้าน (1รูป)',
          'สรุปผล', 'ใบ X-Ray ส่ง (1รูป)',
        ],
      );
      visitTrace('sheets_append_done', { requestId, durationMs: Date.now() - t, success: true });
    } catch (e) {
      this.logger.warn(`Google Sheets append failed: ${e.message} | status=${e.status ?? e.code} | errors=${JSON.stringify(e.errors ?? e.response?.data ?? '-')}`);
      visitTrace('sheets_append_done', { requestId, durationMs: Date.now() - t, success: false, error: e.message });
    }

    // Log to commission sheet if QR-verified slip (no admin approval needed)
    if (params.result === 'buy' && params.slipStatus === 'verified') {
      t = Date.now();
      visitTrace('commission_sheet_append_start', { requestId });
      try {
        const sheetSetting = await this.prisma.setting.findUnique({ where: { key: 'commission_sheet_id' } });
        const sheetId = sheetSetting?.value;
        if (sheetId) {
          await this.googleService.appendToSheetById(
            sheetId,
            [
              now,
              params.userEmail,
              params.slipUrl || '',
              params.details || '',
              params.province || '',
              params.shopName || '',
              String(params.orderAmount ?? 0),
              customerLabel,
            ],
            ['ประทับเวลา', 'ที่อยู่อีเมล', 'สลิปธนาคาร', 'หมายเหตุ (ถ้ามี)', 'จังหวัด', 'ชื่อร้าน', 'ยอดเงิน (บาท)', 'ลูกค้า'],
          );
        }
        visitTrace('commission_sheet_append_done', { requestId, durationMs: Date.now() - t, success: true });
      } catch (e) {
        this.logger.warn(`Commission sheet log failed: ${e.message}`);
        visitTrace('commission_sheet_append_done', { requestId, durationMs: Date.now() - t, success: false, error: e.message });
      }
    }

    // Send to LINE Group
    t = Date.now();
    visitTrace('line_push_start', { requestId });
    const lineResult = await this.lineService.sendToGroups({
      senderId: params.userId,
      files: params.files,
      targetUserIds: [params.userId],
      title: params.shopName,
      price: params.result === 'buy' && params.orderAmount != null
        ? `฿${params.orderAmount.toLocaleString('th-TH')}`
        : '',
      note: noteParts,
      type: 'trip',
    });
    visitTrace('line_push_done', { requestId, durationMs: Date.now() - t, lineResult });

    return { record, lineResult };
  }

  /** Answer for a retried upload whose trip is already saved. Drops the retry's duplicate image files. */
  private duplicateResult(existing: any, userId: string, files: Express.Multer.File[], requestId?: string) {
    if (existing.userId !== userId) {
      throw new ConflictException('รหัสคำขอซ้ำกับรายการอื่น กรุณาลองใหม่');
    }
    for (const f of files ?? []) {
      if (f?.path) fs.promises.unlink(f.path).catch(() => {});
    }
    visitTrace('duplicate_request', { requestId, visitId: existing.id, clientRequestId: existing.clientRequestId });
    return { record: existing, lineResult: null, duplicate: true };
  }

  async findAll(params: {
    userId: string;
    role: string;
    roleName?: string;
    page: number;
    limit: number;
    province?: string;
    district?: string;
    result?: string;
    tripType?: string;
    visitType?: string;
    customerType?: string;
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    slipStatus?: string;
    filterUserId?: string;
  }) {
    const { userId, role, page, limit } = params;
    const roleName = params.roleName ?? role;
    const skip = (page - 1) * limit;

    const viewAll = params.role === 'admin';
    const where: any = {};
    if (!viewAll) where.userId = userId;
    else if (params.filterUserId) where.userId = params.filterUserId;
    if (params.province) where.province = params.province;
    if (params.district) where.district = params.district;
    if (params.result) where.result = params.result;
    if (params.tripType) where.tripType = params.tripType;
    if (params.slipStatus) where.slipStatus = params.slipStatus;
    if (params.visitType) where.visitType = params.visitType;
    if (params.customerType) where.customerType = params.customerType;
    if (params.dateFrom || params.dateTo) {
      where.createdAt = {};
      if (params.dateFrom) where.createdAt.gte = new Date(params.dateFrom.includes('T') ? params.dateFrom : params.dateFrom + "T00:00:00");
      if (params.dateTo) where.createdAt.lte = new Date(params.dateTo.includes('T') ? params.dateTo : params.dateTo + "T23:59:59");
    }
    if (params.search) {
      where.OR = [
        { shopName: { contains: params.search, mode: 'insensitive' } },
        { province: { contains: params.search, mode: 'insensitive' } },
        { user: { fullName: { contains: params.search, mode: 'insensitive' } } },
      ];
    }

    const [data, allFiltered] = await Promise.all([
      this.prisma.visitRecord.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: { user: { select: { fullName: true, email: true } } },
      }),
      this.prisma.visitRecord.findMany({
        where,
        select: { result: true, orderAmount: true },
      }),
    ]);

    const stats = { total: allFiltered.length, buy: 0, noBuy: 0, notFound: 0, totalAmount: 0 };
    for (const r of allFiltered) {
      if (r.result === 'buy') { stats.buy++; stats.totalAmount += r.orderAmount ?? 0; }
      else if (r.result === 'no_buy') stats.noBuy++;
      else if (r.result === 'not_found') stats.notFound++;
    }

    return { data, total: stats.total, page, totalPages: Math.ceil(stats.total / limit), stats };
  }

  async getProvinceStats(params: { userId: string; role: string; roleName?: string; dateFrom?: string; dateTo?: string }) {
    const roleName = params.roleName ?? params.role;
    const viewAll = ['admin', 'manager', 'accountant'].includes(roleName);
    const where: any = {};
    if (!viewAll) where.userId = params.userId;
    if (params.dateFrom || params.dateTo) {
      where.createdAt = {};
      if (params.dateFrom) where.createdAt.gte = new Date(params.dateFrom.includes('T') ? params.dateFrom : params.dateFrom + "T00:00:00");
      if (params.dateTo) where.createdAt.lte = new Date(params.dateTo.includes('T') ? params.dateTo : params.dateTo + "T23:59:59");
    }

    const records = await this.prisma.visitRecord.findMany({
      where,
      select: { province: true, result: true, orderAmount: true },
    });

    const result: Record<string, { total: number; buy: number; noBuy: number; notFound: number; totalAmount: number }> = {};
    for (const r of records) {
      if (!result[r.province]) result[r.province] = { total: 0, buy: 0, noBuy: 0, notFound: 0, totalAmount: 0 };
      result[r.province].total++;
      if (r.result === 'buy') { result[r.province].buy++; result[r.province].totalAmount += r.orderAmount ?? 0; }
      else if (r.result === 'no_buy') result[r.province].noBuy++;
      else if (r.result === 'not_found') result[r.province].notFound++;
    }
    return result;
  }

  async getCommissionSummary(month: string) {
    const [year, monthNum] = month.split('-').map(Number);
    const dateFrom = new Date(year, monthNum - 1, 1);
    const dateTo = new Date(year, monthNum, 0, 23, 59, 59, 999);

    const [slips, settings, prevPosAdjRows, allNegAdjRows, adjThisMonthRows] = await Promise.all([
      this.prisma.slipSubmission.findMany({
        where: {
          slipStatus: { in: ['verified', 'approved', 'pending_approval'] },
          createdAt: { gte: dateFrom, lte: dateTo },
        },
        select: {
          userId: true,
          amount: true,
          debtDeducted: true,
          slipStatus: true,
          isProxy: true,
          user: { select: { id: true, fullName: true, email: true, bankName: true, bankAccount: true } },
        },
      }),
      this.prisma.setting.findMany({
        where: { key: { in: ['commission_rate', 'commission_threshold', 'commission_tiers'] } },
      }),
      // ยอดช่วยยอดเดือนก่อนๆ (positive เท่านั้น, month < currentMonth) — ยอดที่ต้องหักคืน
      this.prisma.commissionAdjustment.groupBy({
        by: ['userId'],
        where: { month: { lt: month }, amount: { gt: 0 } },
        _sum: { amount: true },
      }),
      // ยอดหักคืนทั้งหมด (negative ทุก month) — สิ่งที่หักคืนไปแล้ว
      this.prisma.commissionAdjustment.groupBy({
        by: ['userId'],
        where: { amount: { lt: 0 } },
        _sum: { amount: true },
      }),
      // ยอดเติมเดือนนี้ loan_help เท่านั้น (บวกเข้า commission formula)
      this.prisma.commissionAdjustment.groupBy({
        by: ['userId'],
        where: { month, amount: { gt: 0 }, type: 'loan_help' },
        _sum: { amount: true },
      }),
    ]);

    const settingMap = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    const rate = parseFloat(settingMap['commission_rate'] || '0');
    const threshold = parseFloat(settingMap['commission_threshold'] || '0');
    const tiers = settingMap['commission_tiers'] ? JSON.parse(settingMap['commission_tiers']) : [];

    // ยอดค้างจากเดือนก่อน (เฉพาะ positive เดือนก่อน + negative ทุกเดือน)
    const prevPosMap = new Map<string, number>();
    for (const a of prevPosAdjRows) prevPosMap.set(a.userId, a._sum.amount ?? 0);
    const allNegMap = new Map<string, number>();
    for (const a of allNegAdjRows) allNegMap.set(a.userId, a._sum.amount ?? 0);
    const debtMap = new Map<string, number>();
    const allUserIds = new Set([...prevPosMap.keys(), ...allNegMap.keys()]);
    for (const uid of allUserIds) {
      const debt = Math.max(0, (prevPosMap.get(uid) ?? 0) + (allNegMap.get(uid) ?? 0));
      if (debt > 0) debtMap.set(uid, debt);
    }

    // ยอดเติมเดือนนี้ต่อ user
    const adjThisMonthMap = new Map<string, number>();
    for (const a of adjThisMonthRows) adjThisMonthMap.set(a.userId, a._sum.amount ?? 0);


    const userMap = new Map<string, { user: any; count: number; slipAmount: number; totalDeducted: number; pendingCount: number; proxySlipAmount: number }>();
    for (const slip of slips) {
      if (!userMap.has(slip.userId)) {
        userMap.set(slip.userId, { user: slip.user, count: 0, slipAmount: 0, totalDeducted: 0, pendingCount: 0, proxySlipAmount: 0 });
      }
      const entry = userMap.get(slip.userId)!;
      if (slip.slipStatus === 'pending_approval') {
        entry.pendingCount++;
      } else if (slip.isProxy) {
        // proxy slip: นับรวมยอดเพื่อเช็ค threshold แต่ไม่คิดค่าคอมปกติ
        entry.proxySlipAmount += (slip.amount ?? 0);
      } else {
        entry.count++;
        entry.slipAmount += (slip.amount ?? 0);
        entry.totalDeducted += (slip.debtDeducted ?? 0);
      }
    }

    // ดึง user info สำหรับ users ที่มี adjustment แต่ไม่มี slip เดือนนี้
    const missingUserIds = [...new Set([
      ...Array.from(adjThisMonthMap.keys()),
      ...Array.from(debtMap.keys()),
    ])].filter((uid) => !userMap.has(uid));

    if (missingUserIds.length > 0) {
      const missingUsers = await this.prisma.user.findMany({
        where: { id: { in: missingUserIds } },
        select: { id: true, fullName: true, email: true, bankName: true, bankAccount: true },
      });
      for (const u of missingUsers) {
        userMap.set(u.id, { user: u, count: 0, slipAmount: 0, totalDeducted: 0, pendingCount: 0, proxySlipAmount: 0 });
      }
    }

    const summary = Array.from(userMap.entries())
      .map(([uid, { user, count, slipAmount, totalDeducted, pendingCount, proxySlipAmount }]) => {
        const adjustThisMonth = adjThisMonthMap.get(uid) ?? 0;
        // ยอดช่วย = เงินยืม: บวกเฉพาะเดือนที่ได้ช่วย แล้วหักคืนผ่าน debtDeducted ของสลิปเดือนถัดๆ ไป
        // (ไม่บวก "ยอดช่วยยกมา" อีก — เดิมบวกกลับทำให้ยอดหักคืนถูกหักล้างจนไม่เคยคืนจริง)
        const adjustCarryover = 0;
        const regularBase = calcCommissionBase({ slipAmount, debtDeducted: totalDeducted, helpThisMonth: adjustThisMonth });
        // threshold เช็คจากยอดรวมทั้ง regular + proxy
        const totalForThreshold = regularBase + proxySlipAmount;
        const reachedThreshold = threshold === 0 || totalForThreshold >= threshold;
        // commission คิดจาก regular base เท่านั้น
        let commission = 0;
        if (reachedThreshold && regularBase > 0) {
          if (tiers && tiers.length > 0) {
            let activeTier = tiers[0];
            for (const tier of tiers) {
              if (regularBase >= tier.min) activeTier = tier;
            }
            commission = Math.round(regularBase * activeTier.rate) / 100;
          } else {
            commission = Math.round(regularBase * rate) / 100;
          }
        }
        const outstandingDebt = debtMap.get(uid) ?? 0;
        return {
          userId: uid,
          user: { fullName: user.fullName, email: user.email, bankName: user.bankName, bankAccount: user.bankAccount },
          visitCount: count,
          slipAmount,
          totalDeducted,
          adjustThisMonth,
          adjustCarryover,
          totalAmount: regularBase,
          outstandingDebt,
          reachedThreshold,
          commission,
          pendingCount,
        };
      })
      .sort((a, b) => b.totalAmount - a.totalAmount);

    return { month, settings: { rate, threshold, tiers }, summary };
  }

  async getOverdueCommissions() {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // หาเดือนที่มี verified/approved slips จริง (ย้อนหลังสูงสุด 12 เดือน)
    const activeRows = await this.prisma.$queryRaw<{ month: string }[]>`
      SELECT DISTINCT TO_CHAR("createdAt" AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM') AS month
      FROM "SlipSubmission"
      WHERE "slipStatus" IN ('verified', 'approved')
        AND TO_CHAR("createdAt" AT TIME ZONE 'Asia/Bangkok', 'YYYY-MM') < ${currentMonth}
      ORDER BY month DESC
      LIMIT 12
    `;

    const activeMonths = activeRows.map((r) => r.month);
    if (activeMonths.length === 0) return [];

    // ดึง payments ทั้งหมดของเดือนเหล่านั้นในครั้งเดียว
    const payments = await this.prisma.commissionPayment.findMany({
      where: { month: { in: activeMonths } },
      select: { userId: true, month: true },
    });
    const paidSet = new Set(payments.map((p) => `${p.userId}::${p.month}`));

    const results: any[] = [];

    for (const month of activeMonths) {
      const { summary } = await this.getCommissionSummary(month);
      const [y, m] = month.split('-').map(Number);
      const [cy, cm] = currentMonth.split('-').map(Number);
      const monthsAgo = (cy - y) * 12 + (cm - m);

      for (const row of summary) {
        if (row.reachedThreshold && row.commission > 0 && !paidSet.has(`${row.userId}::${month}`)) {
          results.push({ ...row, month, monthsAgo });
        }
      }
    }

    return results;
  }

  async getMyCommission(userId: string, month: string) {
    const [year, monthNum] = month.split('-').map(Number);
    const dateFrom = new Date(year, monthNum - 1, 1);
    const dateTo = new Date(year, monthNum, 0, 23, 59, 59, 999);

    const [slips, settings, adjThisMonth, prevPosResult, allNegResult] = await Promise.all([
      this.prisma.slipSubmission.findMany({
        where: {
          userId,
          slipStatus: { in: ['verified', 'approved', 'pending_approval'] },
          createdAt: { gte: dateFrom, lte: dateTo },
        },
        select: { id: true, shopName: true, amount: true, debtDeducted: true, slipStatus: true, isProxy: true, createdAt: true },
      }),
      this.prisma.setting.findMany({
        where: { key: { in: ['commission_rate', 'commission_threshold', 'commission_tiers', 'proxy_commission_rate'] } },
      }),
      // ยอดเติมเดือนนี้ loan_help เท่านั้น (บวกเข้า commission formula)
      this.prisma.commissionAdjustment.aggregate({
        where: { userId, month, amount: { gt: 0 }, type: 'loan_help' },
        _sum: { amount: true },
      }),
      // ยอดที่ต้องหักคืน (positive ทุก type, month < current)
      this.prisma.commissionAdjustment.aggregate({
        where: { userId, month: { lt: month }, amount: { gt: 0 } },
        _sum: { amount: true },
      }),
      // ยอดหักคืนทั้งหมด (negative ทุก month)
      this.prisma.commissionAdjustment.aggregate({
        where: { userId, amount: { lt: 0 } },
        _sum: { amount: true },
      }),
    ]);

    const settingMap = Object.fromEntries(settings.map((s) => [s.key, s.value]));
    const rate = parseFloat(settingMap['commission_rate'] || '0');
    const threshold = parseFloat(settingMap['commission_threshold'] || '0');
    const tiers = settingMap['commission_tiers'] ? JSON.parse(settingMap['commission_tiers']) : [];
    const proxyRate = parseFloat(settingMap['proxy_commission_rate'] || '0');

    const confirmedSlips = slips.filter((s) => s.slipStatus !== 'pending_approval');
    const pendingSlips   = slips.filter((s) => s.slipStatus === 'pending_approval');

    const regularSlips = confirmedSlips.filter((s) => !s.isProxy);
    const proxySlips   = confirmedSlips.filter((s) => s.isProxy);

    // ยอดสลิปปกติ
    const slipAmount       = regularSlips.reduce((s, v) => s + (v.amount ?? 0), 0);
    const totalDeducted    = regularSlips.reduce((s, v) => s + (v.debtDeducted ?? 0), 0);
    // ยอดสลิปเก็บแทน
    const proxySlipAmount  = proxySlips.reduce((s, v) => s + (v.amount ?? 0), 0);
    const pendingAmount    = pendingSlips.reduce((s, v) => s + (v.amount ?? 0), 0);

    const adjustThisMonth = adjThisMonth._sum.amount ?? 0;
    const adjustCarryover = 0; // ไม่บวกยอดช่วยยกมา — ดูเหตุผลใน getCommissionSummary

    // ยอดคำนวณค่าคอมปกติ (ไม่รวม proxy)
    const totalAmount = calcCommissionBase({ slipAmount, debtDeducted: totalDeducted, helpThisMonth: adjustThisMonth });

    // ยอดค้างจากเดือนก่อน
    const outstandingDebt = Math.max(0, (prevPosResult._sum.amount ?? 0) + (allNegResult._sum.amount ?? 0));

    const { reachedThreshold, commission, remaining, breakdown } = calculateCommission({ totalAmount, rate, threshold, tiers });

    // ค่าคอมเก็บแทน (คำนวณแยก)
    const proxyCommission = proxyRate > 0 ? Math.round(proxySlipAmount * proxyRate) / 100 : 0;

    return {
      month, visitCount: slips.length,
      slipAmount,           // ยอดสลิปปกติ (gross)
      proxySlipAmount,      // ยอดสลิปเก็บแทน
      totalDeducted,
      adjustThisMonth,
      adjustCarryover,
      totalAmount,          // ยอดคำนวณค่าคอมปกติ
      pendingAmount,
      confirmedCount: confirmedSlips.length, pendingCount: pendingSlips.length,
      outstandingDebt,
      reachedThreshold, commission, remaining, breakdown,
      proxyCommission, proxyRate,
      settings: { rate, threshold, tiers },
    };
  }

  async getCommissionBreakdown(params: { userId: string; month: string }) {
    const [year, monthNum] = params.month.split('-').map(Number);
    const dateFrom = new Date(year, monthNum - 1, 1);
    const dateTo = new Date(year, monthNum, 0, 23, 59, 59, 999);

    const slips = await this.prisma.slipSubmission.findMany({
      where: {
        userId: params.userId,
        slipStatus: { in: ['verified', 'approved'] },
        createdAt: { gte: dateFrom, lte: dateTo },
      },
      select: {
        id: true, shopName: true, amount: true, debtDeducted: true,
        slipUrl: true, slipStatus: true, transRef: true, createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    return slips.map((s) => ({ ...s, orderAmount: s.amount, netAmount: (s.amount ?? 0) - (s.debtDeducted ?? 0) }));
  }

  async approveVisit(params: {
    id: string;
    action: 'approve' | 'reject';
    amount?: number;
    adminId: string;
    role: string;
    roleName?: string;
  }) {
    const roleName = params.roleName ?? params.role;
    if (!['admin', 'accountant'].includes(roleName)) throw new Error('Forbidden');

    const visit = await this.prisma.visitRecord.findUnique({
      where: { id: params.id },
      include: { user: { select: { email: true, fullName: true } } },
    });
    if (!visit) throw new Error('Visit not found');
    if (visit.slipStatus !== 'pending_approval') throw new Error('Visit is not pending approval');

    const finalAmount = params.action === 'approve' && params.amount != null ? params.amount : visit.orderAmount;

    const updated = await this.prisma.visitRecord.update({
      where: { id: params.id },
      data: {
        slipStatus: params.action === 'approve' ? 'approved' : 'rejected',
        orderAmount: finalAmount,
        approvedBy: params.adminId,
        approvedAt: new Date(),
      },
    });

    if (params.action === 'approve') {
      const sheetSetting = await this.prisma.setting.findUnique({ where: { key: 'commission_sheet_id' } });
      const sheetId = sheetSetting?.value;
      if (sheetId) {
        const now = new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' });
        const customerLabel = visit.customerType === 'new' ? 'ลูกค้าใหม่' : 'ลูกค้าเก่า';
        await this.googleService.appendToSheetById(
          sheetId,
          [
            now,
            visit.user?.email || '',
            visit.slipUrl || '',
            visit.details || '',
            visit.province || '',
            visit.shopName || '',
            String(finalAmount ?? 0),
            customerLabel,
          ],
          ['ประทับเวลา', 'ที่อยู่อีเมล', 'สลิปธนาคาร', 'หมายเหตุ (ถ้ามี)', 'จังหวัด', 'ชื่อร้าน', 'ยอดเงิน (บาท)', 'ลูกค้า'],
        );
      }
    }

    return updated;
  }

  async deleteVisit(id: string, userId: string, role: string) {
    const visit = await this.prisma.visitRecord.findUnique({ where: { id } });
    if (!visit) throw new Error('Visit not found');
    if (role !== 'admin' && visit.userId !== userId) throw new Error('Forbidden');
    const imageUrls: string[] = (visit as any).imageUrls ?? [];
    for (const url of imageUrls) {
      try {
        const filename = url.split('/').pop();
        if (filename) {
          const filepath = path.join(process.cwd(), 'uploads', 'line', filename);
          const fs = require('fs');
          if (fs.existsSync(filepath)) fs.unlinkSync(filepath);
        }
      } catch (e) { this.logger.warn(`Failed to delete image: ${(e as Error).message}`); }
    }
    await this.prisma.visitRecord.delete({ where: { id } });
    return { success: true };
  }

  async updateVisit(id: string, userId: string, role: string, data: {
    shopName?: string;
    result?: string;
    orderAmount?: number | null;
    details?: string;
  }) {
    const visit = await (this.prisma.visitRecord.findUnique as any)({ where: { id } });
    if (!visit) throw new Error('Visit not found');
    if (role !== 'admin' && visit.userId !== userId) throw new Error('Forbidden');

    const updated = await this.prisma.visitRecord.update({
      where: { id },
      data: {
        ...(data.shopName !== undefined ? { shopName: data.shopName } : {}),
        ...(data.result !== undefined ? { result: data.result } : {}),
        ...(data.orderAmount !== undefined ? { orderAmount: data.orderAmount } : {}),
        ...(data.details !== undefined ? { details: data.details } : {}),
      },
    });

    const imageUrls: string[] = (visit as any).imageUrls ?? [];
    const shopName = data.shopName ?? visit.shopName;
    const orderAmount = data.orderAmount !== undefined ? data.orderAmount : (visit as any).orderAmount;
    const details = data.details !== undefined ? data.details : (visit as any).details;

    this.lineService.sendToGroupsWithUrls({
      senderId: visit.userId,
      imageUrls,
      targetUserIds: [visit.userId],
      title: shopName,
      price: orderAmount ? `฿${Number(orderAmount).toLocaleString('th-TH')}` : '',
      note: details ?? '',
      type: 'trip',
      isEdit: true,
    }).catch((err) => this.logger.error(`LINE edit-trip failed: ${err.message}`));

    return updated;
  }

  async lastByShop(userId: string, shopName: string) {
    if (!shopName) return null;
    const record = await this.prisma.visitRecord.findFirst({
      where: { userId, shopName },
      orderBy: { createdAt: 'desc' },
      select: { province: true, district: true, shopNote: true, shopPhone: true },
    } as any);
    return record ?? null;
  }
}
