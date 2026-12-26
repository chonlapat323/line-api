import { VisitsService } from './visits.service';

jest.mock('../common/visit-trace.util', () => ({ visitTrace: jest.fn(), appendDailyLog: jest.fn() }));

function makeService(existing: any = null, createImpl?: (...args: any[]) => any) {
  const prisma: any = {
    visitRecord: {
      findUnique: jest.fn().mockResolvedValue(existing),
      create: jest.fn(createImpl ?? (async ({ data }) => ({ id: 'new-visit', ...data }))),
    },
    setting: { findUnique: jest.fn().mockResolvedValue(null) },
  };
  const lineService: any = { sendToGroups: jest.fn().mockResolvedValue({ ok: true }) };
  const googleService: any = { appendToSheetById: jest.fn().mockResolvedValue(undefined) };
  const shopContacts: any = { ensureContactExists: jest.fn() };
  const service = new VisitsService(prisma, lineService, googleService, shopContacts);
  return { service, prisma, lineService, googleService };
}

const baseParams = {
  userId: 'user-1', files: [] as any[], shopName: 'ร้าน A', province: 'กรุงเทพมหานคร', district: '',
  shopNote: '', shopPhone: '', latitude: 13.7, longitude: 100.5, tripType: 'plan', customerType: 'old',
  visitType: 'tak', result: 'no_buy', details: '', orderAmount: null, userEmail: 'a@b.c',
};

describe('VisitsService.create — กันบันทึกทริปซ้ำ', () => {
  it('ไม่มี clientRequestId (แอปเก่า) → บันทึกตามปกติ ไม่ค้นหาซ้ำ', async () => {
    const { service, prisma, lineService } = makeService();
    const res: any = await service.create({ ...baseParams });
    expect(prisma.visitRecord.findUnique).not.toHaveBeenCalled();
    expect(prisma.visitRecord.create).toHaveBeenCalledTimes(1);
    expect(prisma.visitRecord.create.mock.calls[0][0].data.clientRequestId).toBeNull();
    expect(lineService.sendToGroups).toHaveBeenCalledTimes(1);
    expect(res.duplicate).toBeUndefined();
  });

  it('clientRequestId ใหม่ → บันทึกพร้อมเก็บรหัส', async () => {
    const { service, prisma } = makeService(null);
    await service.create({ ...baseParams, clientRequestId: 'req-1' });
    expect(prisma.visitRecord.create.mock.calls[0][0].data.clientRequestId).toBe('req-1');
  });

  it('clientRequestId เคยบันทึกแล้ว → คืนทริปเดิม ไม่สร้างใหม่ ไม่ส่ง LINE/Sheet ซ้ำ', async () => {
    const existing = { id: 'old-visit', userId: 'user-1', clientRequestId: 'req-1' };
    const { service, prisma, lineService, googleService } = makeService(existing);
    const res: any = await service.create({ ...baseParams, clientRequestId: 'req-1' });
    expect(res).toEqual({ record: existing, lineResult: null, duplicate: true });
    expect(prisma.visitRecord.create).not.toHaveBeenCalled();
    expect(lineService.sendToGroups).not.toHaveBeenCalled();
    expect(googleService.appendToSheetById).not.toHaveBeenCalled();
  });

  it('ส่งซ้ำชนกันพร้อมกัน (P2002) → คืนทริปที่บันทึกก่อน', async () => {
    const existing = { id: 'old-visit', userId: 'user-1', clientRequestId: 'req-1' };
    const { service, prisma, lineService } = makeService(null, async () => {
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    prisma.visitRecord.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(existing);
    const res: any = await service.create({ ...baseParams, clientRequestId: 'req-1' });
    expect(res.duplicate).toBe(true);
    expect(res.record.id).toBe('old-visit');
    expect(lineService.sendToGroups).not.toHaveBeenCalled();
  });

  it('รหัสซ้ำแต่เป็นของคนอื่น → ปฏิเสธ', async () => {
    const existing = { id: 'x', userId: 'someone-else', clientRequestId: 'req-1' };
    const { service } = makeService(existing);
    await expect(service.create({ ...baseParams, clientRequestId: 'req-1' })).rejects.toThrow();
  });
});
