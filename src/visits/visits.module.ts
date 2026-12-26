import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { VisitUploadTraceMiddleware } from './visit-upload-trace.middleware';
import { VisitsController } from './visits.controller';
import { VisitsService } from './visits.service';
import { PrismaModule } from '../prisma/prisma.module';
import { LineModule } from '../line/line.module';
import { GoogleModule } from '../google/google.module';
import { SlipModule } from '../slip/slip.module';
import { BankAccountsModule } from '../bank-accounts/bank-accounts.module';
import { ShopContactsModule } from '../shop-contacts/shop-contacts.module';

@Module({
  imports: [PrismaModule, LineModule, GoogleModule, SlipModule, BankAccountsModule, ShopContactsModule],
  controllers: [VisitsController],
  providers: [VisitsService],
})
export class VisitsModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(VisitUploadTraceMiddleware).forRoutes({ path: 'visits', method: RequestMethod.POST });
  }
}
