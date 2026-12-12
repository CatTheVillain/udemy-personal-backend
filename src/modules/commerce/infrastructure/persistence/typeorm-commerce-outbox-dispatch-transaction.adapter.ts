import type { DataSource } from 'typeorm';

import type {
  CommerceOutboxDispatchTransactionPort,
  CommerceOutboxDispatchTransactionWork,
} from '../../application/interfaces/commerce-outbox-dispatch-transaction.port';
import { CommerceOutboxEventPersistenceMapper } from './mappers/commerce-outbox-event.persistence-mapper';
import { SyntheticNotificationDeliveryPersistenceMapper } from './mappers/synthetic-notification-delivery.persistence-mapper';
import { TypeOrmCommerceOutboxEventRepository } from './repositories/typeorm-commerce-outbox-event.repository';
import { TypeOrmSyntheticNotificationDeliveryRepository } from './repositories/typeorm-synthetic-notification-delivery.repository';

export interface TypeOrmCommerceOutboxDispatchTransactionAdapterInput {
  readonly dataSource: DataSource;
}

/** Binds a standalone after-commit dispatch operation to its own active manager. */
export class TypeOrmCommerceOutboxDispatchTransactionAdapter implements CommerceOutboxDispatchTransactionPort {
  public constructor(
    private readonly input: TypeOrmCommerceOutboxDispatchTransactionAdapterInput,
  ) {}

  public run<Result>(work: CommerceOutboxDispatchTransactionWork<Result>): Promise<Result> {
    return this.input.dataSource.transaction('READ COMMITTED', (manager) =>
      work.execute({
        outbox: new TypeOrmCommerceOutboxEventRepository(
          manager,
          new CommerceOutboxEventPersistenceMapper(),
        ),
        deliveries: new TypeOrmSyntheticNotificationDeliveryRepository(
          manager,
          new SyntheticNotificationDeliveryPersistenceMapper(),
        ),
      }),
    );
  }
}
